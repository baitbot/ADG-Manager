import { useEffect, useId, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { CalendarDays, ChevronLeft, ChevronRight } from 'lucide-react'
import { dateInputValue, queryLogDateRange } from '../queryLogs'

const earliestDate = new Date(1970, 0, 1)
const latestDate = new Date(9999, 11, 31)
const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

function shiftMonth(date: Date, amount: number): Date {
  const next = new Date(date)
  next.setDate(1)
  next.setMonth(next.getMonth() + amount)
  const lastDay = new Date(next.getFullYear(), next.getMonth() + 1, 0).getDate()
  next.setDate(Math.min(date.getDate(), lastDay))
  return next
}

export function DatePicker({
  label,
  value,
  onChange,
  describedBy,
}: Readonly<{
  label: string
  value: string
  onChange: (value: string) => void
  describedBy?: string
}>) {
  const id = useId()
  const dialogId = `${id}-calendar`
  const monthId = `${id}-month`
  const [open, setOpen] = useState(false)
  const [focusedDate, setFocusedDate] = useState(() => new Date())
  const dialogRef = useRef<HTMLDialogElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const positionPopup = useRef<() => void>(() => {})

  useEffect(() => {
    if (!open) return
    const dialog = dialogRef.current
    const trigger = triggerRef.current
    if (!dialog || !trigger) return
    const previousFocus = document.activeElement
    const position = () => {
      const anchor = trigger.getBoundingClientRect()
      const popup = dialog.getBoundingClientRect()
      const left = Math.max(8, Math.min(anchor.right - popup.width, window.innerWidth - popup.width - 8))
      const below = anchor.bottom + 8
      const top = below + popup.height <= window.innerHeight - 8 ? below : anchor.top - popup.height - 8
      dialog.style.left = `${left}px`
      dialog.style.top = `${Math.max(8, top)}px`
    }
    dialog.showModal()
    positionPopup.current = position
    position()
    window.addEventListener('resize', position)
    window.addEventListener('scroll', position, true)
    return () => {
      window.removeEventListener('resize', position)
      window.removeEventListener('scroll', position, true)
      dialog.close()
      positionPopup.current = () => {}
      if (previousFocus instanceof HTMLElement) previousFocus.focus({ preventScroll: true })
    }
  }, [open])

  // Calendar navigation keeps one day in the tab order and moves focus with it.
  useEffect(() => {
    if (open) {
      positionPopup.current()
      dialogRef.current
        ?.querySelector<HTMLButtonElement>(`[data-date="${dateInputValue(focusedDate)}"]`)
        ?.focus({ preventScroll: true })
    }
  }, [open, focusedDate])

  const openCalendar = () => {
    let initial = new Date()
    try {
      const range = queryLogDateRange(value, '')
      if (range?.start !== undefined) initial = new Date(range.start)
    } catch {
      // Invalid typed dates remain editable; the calendar starts at today.
    }
    setFocusedDate(initial)
    setOpen(true)
  }
  const moveFocus = (date: Date) => {
    setFocusedDate(new Date(Math.max(earliestDate.getTime(), Math.min(latestDate.getTime(), date.getTime()))))
  }
  const selectDate = (date: string) => {
    onChange(date)
    setOpen(false)
  }
  const handleDayKey = (event: KeyboardEvent<HTMLButtonElement>) => {
    const next = new Date(focusedDate)
    switch (event.key) {
      case 'ArrowLeft':
        next.setDate(next.getDate() - 1)
        break
      case 'ArrowRight':
        next.setDate(next.getDate() + 1)
        break
      case 'ArrowUp':
        next.setDate(next.getDate() - 7)
        break
      case 'ArrowDown':
        next.setDate(next.getDate() + 7)
        break
      case 'Home':
        next.setDate(next.getDate() - next.getDay())
        break
      case 'End':
        next.setDate(next.getDate() + 6 - next.getDay())
        break
      case 'PageUp':
        moveFocus(shiftMonth(next, event.shiftKey ? -12 : -1))
        event.preventDefault()
        return
      case 'PageDown':
        moveFocus(shiftMonth(next, event.shiftKey ? 12 : 1))
        event.preventDefault()
        return
      default:
        return
    }
    event.preventDefault()
    moveFocus(next)
  }
  const year = focusedDate.getFullYear()
  const month = focusedDate.getMonth()
  const firstWeekday = new Date(year, month, 1).getDay()
  const daysInMonth = new Date(year, month + 1, 0).getDate()
  const weekCount = Math.ceil((firstWeekday + daysInMonth) / 7)
  const weeks = Array.from({ length: weekCount }, (_, week) => {
    const firstDay = week * 7 - firstWeekday + 1
    return { firstDay, key: dateInputValue(new Date(year, month, firstDay)) }
  })
  const today = dateInputValue(new Date())

  return (
    <div className="filter-control date-picker-control">
      <label htmlFor={id}>{label}</label>
      <div className="date-picker-value">
        <input
          id={id}
          type="text"
          value={value}
          placeholder="YYYY-MM-DD"
          maxLength={10}
          pattern="\d{4}-\d{2}-\d{2}"
          aria-describedby={describedBy}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown') {
              event.preventDefault()
              openCalendar()
            }
          }}
        />
        <button
          ref={triggerRef}
          type="button"
          className="icon-button date-picker-trigger"
          aria-label={`Open ${label.toLowerCase()} calendar`}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={open ? dialogId : undefined}
          onClick={openCalendar}
        >
          <CalendarDays size={14} />
        </button>
      </div>
      {open &&
        createPortal(
          <dialog
            ref={dialogRef}
            id={dialogId}
            className="date-picker-dialog"
            aria-label={`Choose ${label.toLowerCase()}`}
            onCancel={(event) => {
              event.preventDefault()
              setOpen(false)
            }}
            onPointerDown={(event) => {
              if (event.target !== event.currentTarget) return
              const bounds = event.currentTarget.getBoundingClientRect()
              if (
                event.clientX < bounds.left ||
                event.clientX > bounds.right ||
                event.clientY < bounds.top ||
                event.clientY > bounds.bottom
              )
                setOpen(false)
            }}
          >
            <header className="date-picker-header">
              <button
                type="button"
                className="icon-button"
                aria-label="Previous month"
                disabled={year === 1970 && month === 0}
                onClick={() => moveFocus(shiftMonth(focusedDate, -1))}
              >
                <ChevronLeft size={16} />
              </button>
              <h3 id={monthId} aria-live="polite">
                {focusedDate.toLocaleDateString(undefined, { month: 'long', year: 'numeric' })}
              </h3>
              <button
                type="button"
                className="icon-button"
                aria-label="Next month"
                disabled={year === 9999 && month === 11}
                onClick={() => moveFocus(shiftMonth(focusedDate, 1))}
              >
                <ChevronRight size={16} />
              </button>
            </header>
            <table className="date-picker-calendar" aria-labelledby={monthId}>
              <thead>
                <tr>
                  {weekdays.map((day) => (
                    <th scope="col" key={day}>
                      {day}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {weeks.map(({ firstDay, key: weekKey }) => (
                  <tr key={weekKey}>
                    {weekdays.map((weekday, index) => {
                      const day = firstDay + index
                      if (day < 1 || day > daysInMonth) return <td key={weekday} />
                      const date = new Date(year, month, day)
                      const key = dateInputValue(date)
                      const focused = day === focusedDate.getDate()
                      return (
                        <td key={weekday}>
                          <button
                            data-date={key}
                            type="button"
                            className="date-picker-day"
                            tabIndex={focused ? 0 : -1}
                            aria-label={date.toLocaleDateString(undefined, {
                              weekday: 'long',
                              year: 'numeric',
                              month: 'long',
                              day: 'numeric',
                            })}
                            aria-pressed={value === key}
                            aria-current={today === key ? 'date' : undefined}
                            onKeyDown={handleDayKey}
                            onClick={() => selectDate(key)}
                          >
                            {day}
                          </button>
                        </td>
                      )
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
            <footer className="date-picker-footer">
              <button type="button" className="button button-quiet" onClick={() => selectDate(today)}>
                Today
              </button>
              <button type="button" className="button button-quiet" onClick={() => selectDate('')}>
                Clear date
              </button>
              <button type="button" className="button button-quiet" onClick={() => setOpen(false)}>
                Close
              </button>
            </footer>
          </dialog>,
          document.body,
        )}
    </div>
  )
}
