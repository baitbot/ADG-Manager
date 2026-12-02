import assert from 'node:assert/strict'
import test from 'node:test'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { Window } from 'happy-dom'
import {
  resolveTrafficChartWindow,
  resizeTrafficChartWindow,
  shiftTrafficChartWindow,
  selectTrafficChartWindow,
  formatTrafficChartHour,
  formatTrafficChartMinute,
  Sparkline,
  TrafficChart,
} from '../src/components/DashboardVisuals.tsx'
import { buildMinuteTrafficSeries } from '../src/models/trafficChart.ts'

const hourMs = 60 * 60 * 1_000
const minuteMs = 60 * 1_000
const makeHours = (start, count = 24) => Array.from({ length: count }, (_, index) => new Date(start + index * hourMs))
const makeMinutes = (start, count = 24 * 60) => Array.from({ length: count }, (_, index) => new Date(start + index * minuteMs))

test('minute traffic aggregation counts raw timestamps in local-time-safe minute buckets', () => {
  const start = Date.parse('2026-10-12T08:00:00Z')
  const entries = [
    { time: new Date(start + 4 * minuteMs + 5_000).toISOString() },
    { time: new Date(start + 4 * minuteMs + 59_000).toISOString() },
    { time: new Date(start + 5 * minuteMs).toISOString() },
    { time: new Date(start + 2 * hourMs).toISOString() },
  ]
  const { minuteStarts, series } = buildMinuteTrafficSeries(makeHours(start, 2), [
    { id: 'dns', name: 'Primary', enabled: true, entries },
    { id: 'disabled', name: 'Disabled', enabled: false, entries },
  ])

  assert.equal(minuteStarts.length, 120)
  assert.deepEqual(minuteStarts.slice(4, 7).map((minute) => minute.getTime()), [
    start + 4 * minuteMs,
    start + 5 * minuteMs,
    start + 6 * minuteMs,
  ])
  assert.equal(series.length, 1)
  assert.equal(series[0].values[4], 2)
  assert.equal(series[0].values[5], 1)
  assert.equal(series[0].values.reduce((sum, count) => sum + count, 0), 3)
})

test('traffic chart windows zoom, pan, preserve timestamps on refresh, and clamp expired ranges', () => {
  const hours = makeHours(Date.parse('2026-10-12T00:00:00Z'))
  const full = { size: hours.length, startAt: hours[0].getTime() }
  assert.deepEqual(resolveTrafficChartWindow(hours, full), {
    startIndex: 0,
    endIndex: 24,
    size: 24,
    maxStartIndex: 0,
  })

  const zoomed = resizeTrafficChartWindow(hours, full, 'in')
  assert.deepEqual(resolveTrafficChartWindow(hours, zoomed), {
    startIndex: 8,
    endIndex: 16,
    size: 8,
    maxStartIndex: 16,
  })
  assert.deepEqual(selectTrafficChartWindow(hours, full, 4, 10), {
    size: 7,
    startAt: hours[4].getTime(),
  })
  assert.deepEqual(selectTrafficChartWindow(hours, full, 7, 7), {
    size: 1,
    startAt: hours[7].getTime(),
  })
  assert.deepEqual(selectTrafficChartWindow(hours, zoomed, 7, 0), {
    size: 8,
    startAt: hours[8].getTime(),
  })
  const earlier = shiftTrafficChartWindow(hours, zoomed, -1)
  assert.equal(resolveTrafficChartWindow(hours, earlier).startIndex, 4)
  const later = shiftTrafficChartWindow(hours, earlier, 1)
  assert.equal(resolveTrafficChartWindow(hours, later).startIndex, 8)

  const rolled = [...hours.slice(1), new Date(hours.at(-1).getTime() + hourMs)]
  assert.equal(resolveTrafficChartWindow(rolled, zoomed).startIndex, 7)
  const missingHour = hours.filter((_, index) => index !== 6)
  assert.equal(resolveTrafficChartWindow(missingHour, { size: 8, startAt: hours[8].getTime() }).startIndex, 7)
  const expired = [...hours.slice(8), ...makeHours(hours.at(-1).getTime() + hourMs, 8)]
  assert.equal(resolveTrafficChartWindow(expired, zoomed).startIndex, 0)
  assert.equal(resolveTrafficChartWindow([], full).size, 0)
})

async function exerciseTrafficChart(exercise) {
  const hours = makeHours(Date.parse('2026-10-12T00:00:00Z'))
  const series = [
    { id: 'dns', name: 'Primary', values: hours.map((_, index) => (index === 0 ? 1_000 : index)) },
    { id: 'backup', name: 'Backup', values: hours.map((_, index) => index * 2) },
  ]
  const serverColor = (id) => (id === 'dns' ? '#2878c8' : '#ca652a')
  const browser = new Window({ url: 'http://localhost' })
  const globalKeys = [
    'window',
    'document',
    'navigator',
    'HTMLElement',
    'Element',
    'SVGElement',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'IS_REACT_ACT_ENVIRONMENT',
  ]
  const previous = new Map(globalKeys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  Object.assign(globalThis, {
    window: browser,
    document: browser.document,
    navigator: browser.navigator,
    HTMLElement: browser.HTMLElement,
    Element: browser.Element,
    SVGElement: browser.SVGElement,
    requestAnimationFrame: browser.requestAnimationFrame.bind(browser),
    cancelAnimationFrame: browser.cancelAnimationFrame.bind(browser),
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  const host = browser.document.createElement('div')
  browser.document.body.append(host)
  const root = createRoot(host)
  const render = async (nextHours = hours, nextSeries = series) => {
    const nextMinuteStarts = nextHours.length ? makeMinutes(nextHours[0].getTime(), nextHours.length * 60) : []
    const nextMinuteSeries = nextSeries.map((item) => ({
      ...item,
      values: nextMinuteStarts.map((_, index) => (index % 60 === 5 ? item.values[Math.floor(index / 60)] ?? 0 : 0)),
    }))
    await act(async () => {
      root.render(React.createElement(TrafficChart, {
        series: nextSeries,
        hourStarts: nextHours,
        minuteStarts: nextMinuteStarts,
        minuteSeries: nextMinuteSeries,
        serverIds: ['dns', 'backup'],
        serverColor,
      }))
      await Promise.resolve()
    })
  }
  const click = async (selector) => {
    const button = host.querySelector(selector)
    assert.ok(button, `missing ${selector}`)
    await act(async () => {
      button.click()
      await Promise.resolve()
    })
  }
  const xAxisLabels = () => host.querySelectorAll('.recharts-xAxis-tick-labels .recharts-cartesian-axis-tick-value')
  const yAxisLabels = () => host.querySelectorAll('.recharts-yAxis-tick-labels .recharts-cartesian-axis-tick-value')

  try {
    await exercise({ render, click, host, browser, hours, root, xAxisLabels, yAxisLabels })
  } finally {
    await act(async () => root.unmount())
    await browser.happyDOM.close()
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
  }
}

test('traffic chart controls rescale visible points and expose details to focus and click', async () => {
  await exerciseTrafficChart(async ({ render, click, host, browser, hours, root, xAxisLabels, yAxisLabels }) => {
    await render()
    assert.match(host.querySelector('.traffic-chart-range').textContent, /24 hours/)
    assert.equal(xAxisLabels().length, 7)
    assert.equal(host.querySelectorAll('circle').length, 48)
    assert.equal(host.querySelector('button[aria-label="Show earlier hours"]').disabled, true)
    assert.equal([...yAxisLabels()].at(-1).textContent, '1,000')

    await click('button[aria-label="Zoom in"]')
    assert.match(host.querySelector('.traffic-chart-range').textContent, /8 hours/)
    assert.equal(host.querySelectorAll('circle').length, 16)
    assert.equal(xAxisLabels().length, 5)
    assert.notEqual([...yAxisLabels()].at(-1).textContent, '1,000')
    assert.equal(host.querySelector('button[aria-label="Show earlier hours"]').disabled, false)

    await click('button[aria-label="Show earlier hours"]')
    assert.ok(host.querySelector('.traffic-chart-range').textContent.includes(formatTrafficChartHour(hours[4])))
    await click('button[aria-label="Show later hours"]')
    assert.equal(host.querySelector('circle[data-hour-index="8"]') !== null, true)

    const rolledHours = [...hours.slice(1), new Date(hours.at(-1).getTime() + hourMs)]
    await render(rolledHours)
    assert.equal(host.querySelector('circle[data-hour-index="7"]') !== null, true)

    await click('button[aria-label="Reset zoom"]')
    assert.match(host.querySelector('.traffic-chart-range').textContent, /24 hours/)
    assert.equal(host.querySelector('button[aria-label="Reset zoom"]').disabled, true)

    await click('button[aria-label="Zoom in"]')
    const focusedPoint = host.querySelector('.traffic-chart-keyboard-points button')
    await act(async () => {
      focusedPoint.focus()
      await Promise.resolve()
    })
    assert.equal(host.querySelector('.chart-point-detail').hidden, false)
    assert.match(host.querySelector('.chart-point-detail').textContent, /Primary/)
    assert.match(host.querySelector('.chart-point-detail').textContent, /Backup/)
    assert.match(focusedPoint.getAttribute('aria-label'), /requests/)

    const hourPicker = host.querySelector('select[aria-label="Choose a time for exact traffic counts"]')
    assert.equal(hourPicker.options.length, 9)
    await act(async () => {
      hourPicker.value = hourPicker.options[2].value
      hourPicker.dispatchEvent(new browser.Event('change', { bubbles: true }))
      await Promise.resolve()
    })
    assert.ok(host.querySelector('.chart-point-detail').textContent.includes(formatTrafficChartHour(rolledHours[9])))

    await act(async () => {
      host.querySelector('.chart-point').dispatchEvent(new browser.MouseEvent('click', { bubbles: true }))
      await Promise.resolve()
    })
    assert.equal(host.querySelector('.chart-point-detail').hidden, false)
    assert.equal(host.querySelector('.chart-point-detail-dismiss').textContent.trim(), 'Hide details')
    await click('.chart-point-detail-dismiss')
    assert.equal(host.querySelector('.chart-point-detail').hidden, true)

    await click('button[aria-label="Zoom in"]')
    await click('button[aria-label="Zoom in"]')
    assert.equal(host.querySelectorAll('circle').length, 2)
    assert.equal(xAxisLabels().length, 1)
    assert.equal(host.querySelector('button[aria-label="Zoom in"]').disabled, false)
    assert.equal(host.querySelector('button[aria-label="Show later hours"]').disabled, false)
    const selectedHourIndex = Number(host.querySelector('.chart-point').getAttribute('data-hour-index'))
    await click('button[aria-label="Zoom in"]')
    assert.match(host.querySelector('.traffic-chart-range').textContent, /60 minutes/)
    assert.equal(host.querySelectorAll('.chart-point').length, 120)
    assert.equal(xAxisLabels().length, 7)
    const minutePicker = host.querySelector('select[aria-label="Choose a time for exact traffic counts"]')
    assert.equal(minutePicker.options.length, 61)
    const selectedMinute = new Date(rolledHours[selectedHourIndex].getTime() + 5 * minuteMs)
    await act(async () => {
      minutePicker.value = String(selectedMinute.getTime())
      minutePicker.dispatchEvent(new browser.Event('change', { bubbles: true }))
      await Promise.resolve()
    })
    const minuteDetail = host.querySelector('.chart-point-detail').textContent
    assert.ok(minuteDetail.includes(formatTrafficChartMinute(selectedMinute)))
    assert.match(minuteDetail, new RegExp(`Primary:\\s*${selectedHourIndex}`))
    assert.match(minuteDetail, new RegExp(`Backup:\\s*${selectedHourIndex * 2}`))
    await click('button[aria-label="Zoom in"]')
    assert.match(host.querySelector('.traffic-chart-range').textContent, /20 minutes/)
    assert.equal(host.querySelectorAll('.chart-point').length, 40)
    await click('button[aria-label="Zoom out"]')
    assert.match(host.querySelector('.traffic-chart-range').textContent, /60 minutes/)
    await click('button[aria-label="Zoom out"]')
    assert.match(host.querySelector('.traffic-chart-range').textContent, /1 hour/)
    assert.equal(host.querySelectorAll('.chart-point').length, 2)

    await click('button[aria-label="Reset zoom"]')
    await render(hours, [{ id: 'dns', name: 'Primary', values: new Array(24).fill(0) }])
    assert.equal(host.querySelector('.chart-empty-state').textContent.includes('No recorded'), true)
    assert.deepEqual(
      [...yAxisLabels()].map((label) => label.textContent),
      ['0', '1'],
    )
    assert.equal(host.querySelectorAll('circle').length, 24)
    await render(hours, [])
    assert.equal(host.querySelectorAll('circle').length, 0)
    assert.ok(host.querySelector('.chart-empty-state'))

    await render()
    const svg = host.querySelector('svg.recharts-surface')
    const chartBounds = () => ({ left: 0, top: 0, right: 900, bottom: 264, width: 900, height: 264 })
    svg.getBoundingClientRect = chartBounds
    host.querySelector('.recharts-wrapper').getBoundingClientRect = chartBounds
    const mouseEvent = (type, clientX, clientY) => new browser.MouseEvent(type, {
      bubbles: true,
      button: 0,
      clientX,
      clientY,
    })
    const brushStartX = 52 + (4 / 23) * (884 - 52)
    const brushEndX = 52 + (10 / 23) * (884 - 52)
    await act(async () => {
      svg.dispatchEvent(mouseEvent('mousemove', brushStartX, 100))
      svg.dispatchEvent(mouseEvent('mousedown', brushStartX, 100))
      await Promise.resolve()
    })
    await act(async () => {
      svg.dispatchEvent(mouseEvent('mouseup', brushStartX, 100))
      await Promise.resolve()
    })
    assert.match(host.querySelector('.traffic-chart-range').textContent, /24 hours/)
    await act(async () => {
      svg.dispatchEvent(mouseEvent('mousemove', brushStartX, 100))
      svg.dispatchEvent(mouseEvent('mousedown', brushStartX, 100))
      await Promise.resolve()
    })
    await act(async () => {
      svg.dispatchEvent(mouseEvent('mousemove', brushEndX, 180))
      await Promise.resolve()
    })
    const brush = host.querySelector('.chart-zoom-selection .recharts-reference-area-rect')
    assert.ok(brush)
    assert.equal(brush.getAttribute('stroke'), 'none')
    assert.ok(Number(brush.getAttribute('height')) > 0)
    assert.ok(Number(brush.getAttribute('width')) > 0)
    await act(async () => {
      svg.dispatchEvent(mouseEvent('mouseup', brushEndX, 180))
      await Promise.resolve()
    })
    assert.match(host.querySelector('.traffic-chart-range').textContent, /7 hours/)
    assert.ok(host.querySelector('.traffic-chart-range').textContent.includes(formatTrafficChartHour(hours[4])))
    assert.equal(host.querySelectorAll('.chart-point').length, 14)

    const singleHourX = 52 + (3 / 6) * (884 - 52)
    await act(async () => {
      svg.dispatchEvent(mouseEvent('mousemove', singleHourX, 100))
      await Promise.resolve()
    })
    await act(async () => {
      svg.dispatchEvent(mouseEvent('mousedown', singleHourX - 8, 100))
      await Promise.resolve()
    })
    await act(async () => {
      svg.dispatchEvent(mouseEvent('mousemove', singleHourX + 8, 180))
      await Promise.resolve()
    })
    assert.ok(Number(host.querySelector('.chart-zoom-selection .recharts-reference-area-rect').getAttribute('width')) > 0)
    await act(async () => {
      svg.dispatchEvent(mouseEvent('mouseup', singleHourX + 8, 180))
      await Promise.resolve()
    })
    assert.match(host.querySelector('.traffic-chart-range').textContent, /60 minutes/)
    assert.equal(host.querySelectorAll('.chart-point').length, 120)

    await act(async () => {
      root.render(React.createElement(Sparkline, { values: [0, 2, 1], color: '#2878c8' }))
      await Promise.resolve()
    })
    assert.ok(host.querySelector('.server-sparkline-chart .recharts-area'))
  })
})

test('inspecting minute details does not reformat the visible chart', async () => {
  await exerciseTrafficChart(async ({ render, click, host, browser }) => {
    await render()
    for (let index = 0; index < 4; index += 1) await click('button[aria-label="Zoom in"]')
    assert.match(host.querySelector('.traffic-chart-range').textContent, /60 minutes/)

    const DateTimeFormat = Intl.DateTimeFormat
    let formatterCount = 0
    Intl.DateTimeFormat = new Proxy(DateTimeFormat, {
      construct(target, args) {
        formatterCount += 1
        return Reflect.construct(target, args)
      },
    })
    try {
      const point = host.querySelector('.chart-point')
      await act(async () => {
        point.dispatchEvent(new browser.MouseEvent('mouseover', { bubbles: true }))
      })
      const detail = host.querySelector('.chart-point-detail')
      assert.equal(detail.hidden, false)
      assert.match(detail.textContent, /Primary/)
      assert.equal(formatterCount, 0, 'point hover should reuse formatted labels')
    } finally {
      Intl.DateTimeFormat = DateTimeFormat
    }
  })
})

test('minute zoom returns to hourly traffic after deep zoom or panning', async () => {
  await exerciseTrafficChart(async ({ render, click, host }) => {
    await render()
    const range = () => host.querySelector('.traffic-chart-range').textContent
    for (const minuteZooms of [2, 3, 4]) {
      await click('button[aria-label="Reset zoom"]')
      for (let index = 0; index < 4 + minuteZooms; index += 1) await click('button[aria-label="Zoom in"]')
      assert.match(range(), new RegExp(` · ${minuteZooms === 2 ? 7 : minuteZooms === 3 ? 3 : 1} minutes?`))
      for (let index = 0; index < 10 && range().includes('minute'); index += 1) {
        await click('button[aria-label="Zoom out"]')
      }
      assert.match(range(), / · \d+ hours?$/)
      for (let index = 0; index < 5 && !host.querySelector('button[aria-label="Zoom out"]').disabled; index += 1) {
        await click('button[aria-label="Zoom out"]')
      }
      assert.match(range(), / · 24 hours$/)
    }

    for (const direction of ['earlier', 'later']) {
      await click('button[aria-label="Reset zoom"]')
      for (let index = 0; index < 4; index += 1) await click('button[aria-label="Zoom in"]')
      await click(`button[aria-label="Show ${direction} minutes"]`)
      const minuteOptions = host.querySelector('.traffic-chart-time-picker select').options
      const firstMinute = Number(minuteOptions[1].value)
      const lastMinute = Number(minuteOptions[minuteOptions.length - 1].value)
      await click('button[aria-label="Zoom out"]')
      assert.match(range(), / · 2 hours$/)
      const hourOptions = host.querySelector('.traffic-chart-time-picker select').options
      assert.ok(Number(hourOptions[1].value) <= firstMinute)
      assert.ok(Number(hourOptions[hourOptions.length - 1].value) + hourMs > lastMinute)
    }
  })
})

test('an empty zoomed range does not claim that the entire day has no traffic', async () => {
  await exerciseTrafficChart(async ({ render, click, host, hours }) => {
    await render(hours, [{ id: 'dns', name: 'Primary', values: hours.map((_, index) => index === 0 ? 100 : 0) }])
    assert.equal(host.querySelector('.chart-empty-state'), null)
    await click('button[aria-label="Zoom in"]')
    assert.equal(host.querySelector('.chart-empty-state').textContent, 'No recorded DNS requests in the visible time range.')
    await click('button[aria-label="Reset zoom"]')
    assert.equal(host.querySelector('.chart-empty-state'), null)
  })
})

test('dragging into chart margins or beyond the chart clamps the selected range', async () => {
  await exerciseTrafficChart(async ({ render, click, host, browser, hours }) => {
    await render()
    const cases = [
      { startIndex: 4, endX: 890, endY: 100, firstIndex: 4, size: 20 },
      { startIndex: 4, endX: 950, endY: 100, firstIndex: 4, size: 20 },
      { startIndex: 10, endX: 10, endY: 100, firstIndex: 0, size: 11 },
      { startIndex: 10, endX: -50, endY: 100, firstIndex: 0, size: 11 },
      { startIndex: 4, endX: 52 + (10 / 23) * (884 - 52), endY: 10, firstIndex: 4, size: 7 },
    ]
    for (const { startIndex, endX, endY, firstIndex, size } of cases) {
      await click('button[aria-label="Reset zoom"]')
      const svg = host.querySelector('svg.recharts-surface')
      const chartBounds = () => ({ left: 0, top: 0, right: 900, bottom: 264, width: 900, height: 264 })
      svg.getBoundingClientRect = chartBounds
      host.querySelector('.recharts-wrapper').getBoundingClientRect = chartBounds
      const dispatch = async (type, clientX, clientY) => act(async () => {
        svg.dispatchEvent(new browser.MouseEvent(type, { bubbles: true, button: 0, clientX, clientY }))
        await Promise.resolve()
      })
      const startX = 52 + (startIndex / 23) * (884 - 52)
      await dispatch('mousemove', startX, 100)
      await dispatch('mousedown', startX, 100)
      await dispatch('mousemove', endX, endY)
      const selection = host.querySelector('.chart-zoom-selection .recharts-reference-area-rect')
      assert.ok(Number(selection.getAttribute('width')) > 0)
      await dispatch('mouseup', endX, endY)
      const range = host.querySelector('.traffic-chart-range').textContent
      assert.match(range, new RegExp(` · ${size} hours$`))
      assert.ok(range.includes(formatTrafficChartHour(hours[firstIndex])))
    }
  })
})
