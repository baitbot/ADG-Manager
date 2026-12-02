import { useState } from 'react'
import { exportConfigJson } from '../models/config'
import type { AppConfig } from '../models/config'
import { maxConfigImportSize } from '../models/config-validation'

export function ConfigTransfer({
  savedConfig,
  disabled,
  onImport,
}: Readonly<{
  savedConfig: AppConfig | null
  disabled: boolean
  onImport: (source: string) => void
}>) {
  const [source, setSource] = useState('')
  const [readingFile, setReadingFile] = useState(false)
  const [exportPreview, setExportPreview] = useState('')
  const [exportMessage, setExportMessage] = useState('')
  const [importMessage, setImportMessage] = useState('')
  const [importError, setImportError] = useState('')

  const copyConfig = async () => {
    if (!savedConfig) return
    const json = exportConfigJson(savedConfig)
    setExportMessage('')
    setExportPreview('')
    try {
      await navigator.clipboard.writeText(json)
      setExportMessage('Configuration JSON copied.')
    } catch {
      setExportPreview(json)
      setExportMessage('Clipboard unavailable. Select and copy the JSON below.')
    }
  }

  const downloadConfig = () => {
    if (!savedConfig) return
    const blob = new Blob([exportConfigJson(savedConfig)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = 'adguard-manager-config.json'
    document.body.append(link)
    link.click()
    link.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1_000)
  }

  const readFile = async (file: File) => {
    setImportMessage('')
    setImportError('')
    setReadingFile(true)
    try {
      if (file.size > maxConfigImportSize) throw new Error('Configuration JSON file is too large.')
      setSource(await file.text())
    } catch (error) {
      setImportError(error instanceof Error ? error.message : 'Could not read the JSON file.')
    } finally {
      setReadingFile(false)
    }
  }

  const loadImport = () => {
    setImportMessage('')
    setImportError('')
    try {
      onImport(source)
      setSource('')
      setImportMessage('Configuration loaded into Settings. Review it, then select Save configuration.')
    } catch (error) {
      setImportError(error instanceof Error ? error.message : 'Could not import configuration.')
    }
  }

  return (
    <section className="settings-section" aria-labelledby="config-transfer-heading">
      <div className="settings-section-heading">
        <div>
          <h2 id="config-transfer-heading">Import and export configuration</h2>
          <p>Export your saved server settings and retention period as JSON. Passwords are omitted.</p>
        </div>
      </div>
      <div className="server-fields">
        <div className="field field-wide">
          <span>Export saved configuration</span>
          <div className="settings-actions">
            <button type="button" className="button button-outline" disabled={!savedConfig || disabled} onClick={copyConfig}>
              Copy JSON
            </button>
            <button type="button" className="button button-outline" disabled={!savedConfig || disabled} onClick={downloadConfig}>
              Download JSON
            </button>
          </div>
          <output>{exportMessage}</output>
          {exportPreview && (
            <textarea
              aria-label="Exported configuration JSON"
              readOnly
              rows={6}
              value={exportPreview}
              onFocus={(event) => event.currentTarget.select()}
            />
          )}
        </div>
        <label className="field field-wide">
          <span>Import JSON file</span>
          <input
            type="file"
            accept=".json,application/json"
            disabled={disabled || readingFile}
            onChange={(event) => {
              const file = event.currentTarget.files?.[0]
              event.currentTarget.value = ''
              if (file) void readFile(file)
            }}
          />
          <small>Choose a file to fill the JSON field below.</small>
        </label>
        <label className="field field-wide">
          <span>Paste configuration JSON</span>
          <textarea
            rows={6}
            spellCheck={false}
            autoComplete="off"
            disabled={disabled || readingFile}
            value={source}
            onInput={(event) => {
              setSource(event.currentTarget.value)
              setImportMessage('')
              setImportError('')
            }}
          />
          <small>
            Loading replaces the current edits. Review server URLs and retention, and re-enter passwords if needed before saving.
          </small>
        </label>
        <div className="field field-wide">
          <div className="settings-actions">
            <button
              type="button"
              className="button button-outline"
              disabled={disabled || readingFile || !source.trim()}
              onClick={loadImport}
            >
              {readingFile ? 'Reading file…' : 'Load JSON into Settings'}
            </button>
          </div>
          {importError && <small className="save-error" role="alert">{importError}</small>}
          <output>{importMessage}</output>
        </div>
      </div>
    </section>
  )
}
