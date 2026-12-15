// packages/tlembed/src/client/SettingsPage.tsx
//
// 设置面板本体：模式选择 + 参数表单 + 保存/恢复默认/重建索引。
//
// 约定：
// - 渲染只用内联样式，不依赖宿主的 CSS 变量（版本之间会改名），深色/浅色都靠 inherit。
// - 所有 remote 调用都过 unwrap()，失败落到面板上的一行提示，绝不让异常逃出组件。
// - 「重建索引」不是本地动作：它把时间戳写进配置当命令，宿主重载插件后由
//   tlembed 自己执行一次。
import React, { useCallback, useEffect, useMemo, useState } from 'react'
import type { ReactElement } from 'react'
import type { ConfigOp, RemoteSettingsLike } from './host.js'
import {
  CHANNEL_MODES,
  SETTINGS_NS,
  buildSavePlan,
  draftOf,
  fieldsFromView,
  isDirty,
  isConflict,
  pickNamespace,
  reindexOp,
  resetField,
  unwrap,
} from './model.js'
import type { ChannelModeValue, DescribeView, FieldDraft, FieldSpec } from './model.js'
import { format } from './i18n.js'

export interface SectionProps {
  settings?: RemoteSettingsLike
  t: (key: string) => string
}

type Notice = { kind: 'info' | 'ok' | 'error'; text: string }

/**
 * describe() 的等待上限。
 *
 * 宿主 RPC 在正常情况下 10ms 级返回；一旦宿主那侧的设置通道没恢复（例如
 * 桌面端页面不在 http origin、RPC 请求挂在自定义 scheme 上永不落地），
 * promise 会永久 pending，面板就永远停在「正在读取设置…」—— 那是最难自查的
 * 一种状态：既没有错误也没有结果。超时把它变成一行可见的失败原因。
 */
const DESCRIBE_TIMEOUT_MS = 10_000

function withTimeout<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms)
    work.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(String(error)))
      },
    )
  })
}

const COLORS: Record<Notice['kind'], string> = {
  info: 'rgba(128,128,128,0.9)',
  ok: 'rgb(56,160,96)',
  error: 'rgb(200,72,72)',
}

const box: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 12,
  padding: '4px 0 8px',
  font: 'inherit',
  color: 'inherit',
}

const group: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 8,
  padding: '10px 12px',
  border: '1px solid rgba(128,128,128,0.28)',
  borderRadius: 8,
}

const row: React.CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'minmax(120px, 180px) minmax(0, 1fr)',
  gap: 10,
  alignItems: 'start',
}

const labelStyle: React.CSSProperties = { fontSize: 13, opacity: 0.9, paddingTop: 6 }
const hintStyle: React.CSSProperties = { fontSize: 11.5, opacity: 0.62, marginTop: 4, lineHeight: 1.45 }

const inputStyle: React.CSSProperties = {
  width: '100%',
  boxSizing: 'border-box',
  padding: '6px 8px',
  font: 'inherit',
  fontSize: 13,
  color: 'inherit',
  background: 'rgba(128,128,128,0.10)',
  border: '1px solid rgba(128,128,128,0.32)',
  borderRadius: 6,
}

function buttonStyle(active: boolean, disabled: boolean): React.CSSProperties {
  return {
    padding: '5px 10px',
    font: 'inherit',
    fontSize: 12.5,
    color: 'inherit',
    cursor: disabled ? 'not-allowed' : 'pointer',
    opacity: disabled ? 0.5 : 1,
    background: active ? 'rgba(80,150,255,0.18)' : 'rgba(128,128,128,0.12)',
    border: `1px solid ${active ? 'rgba(80,150,255,0.65)' : 'rgba(128,128,128,0.32)'}`,
    borderRadius: 6,
  }
}

export function TlembedSettingsSection(props: SectionProps): ReactElement {
  const { settings, t } = props
  const [describeView, setDescribeView] = useState<DescribeView | undefined>(undefined)
  const [namespace, setNamespace] = useState<string | undefined>(undefined)
  const [revision, setRevision] = useState<number | undefined>(undefined)
  const [fields, setFields] = useState<FieldSpec[]>([])
  const [draft, setDraft] = useState<FieldDraft>({})
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<Notice | undefined>(undefined)
  const [fatal, setFatal] = useState<string | undefined>(undefined)

  const applyDescribe = useCallback((next: DescribeView | undefined) => {
    setDescribeView(next)
    const picked = pickNamespace(next)
    if (picked === undefined) {
      setFields([])
      setDraft({})
      setNamespace(undefined)
      setRevision(undefined)
      return
    }
    const nextFields = fieldsFromView(picked)
    setNamespace(typeof picked.ns === 'string' ? picked.ns : SETTINGS_NS)
    setRevision(typeof picked.revision === 'number' ? picked.revision : undefined)
    setFields(nextFields)
    setDraft(draftOf(nextFields))
  }, [])

  const load = useCallback(async () => {
    if (settings === undefined) {
      setFatal('no-remote')
      return
    }
    try {
      const described = await withTimeout(
        Promise.resolve(settings.describe()),
        DESCRIBE_TIMEOUT_MS,
        `设置通道 ${DESCRIBE_TIMEOUT_MS / 1000}s 内无响应：宿主 RPC 未恢复（重启 DSH，或在浏览器里打开 GUI 再试）`,
      )
      const result = unwrap<DescribeView>(described as DescribeView)
      if (!result.ok) {
        setFatal(result.message)
        return
      }
      setFatal(undefined)
      applyDescribe(result.value)
    } catch (error) {
      setFatal(error instanceof Error ? error.message : String(error))
    }
  }, [applyDescribe, settings])

  useEffect(() => {
    void load()
  }, [load])

  const mutable = useMemo(() => {
    if (describeView !== undefined && describeView.writable === false) return false
    return namespace !== undefined
  }, [describeView, namespace])

  const dirty = isDirty(fields, draft)
  const mode = String(draft['mode'] ?? 'hybrid') as ChannelModeValue

  const setValue = useCallback((key: string, value: string | boolean) => {
    setDraft((previous) => ({ ...previous, [key]: value }))
  }, [])

  const save = useCallback(async () => {
    if (settings === undefined || namespace === undefined) return
    const plan = buildSavePlan(fields, draft)
    if (plan.invalid !== undefined) {
      setNotice({ kind: 'error', text: format(t('invalid'), { field: t(`field_${plan.invalid}`) }) })
      return
    }
    const ops: ConfigOp[] = []
    for (const key of plan.unset) ops.push({ op: 'unset', path: [key] })
    for (const [key, value] of Object.entries(plan.patch)) ops.push({ op: 'set', path: [key], value })
    if (ops.length === 0) {
      setNotice({ kind: 'info', text: t('unchanged') })
      return
    }
    setBusy(true)
    try {
      const result = unwrap<DescribeView>((await settings.mutate(namespace, ops, revision)) as DescribeView)
      if (!result.ok) {
        setNotice({ kind: 'error', text: isConflict(result.message) ? t('conflict') : result.message })
        await load()
        return
      }
      if (result.value !== undefined) applyDescribe(result.value)
      else await load()
      setNotice({ kind: 'ok', text: t('saved') })
    } catch (error) {
      setNotice({ kind: 'error', text: error instanceof Error ? error.message : String(error) })
    } finally {
      setBusy(false)
    }
  }, [applyDescribe, draft, fields, load, namespace, revision, settings, t])

  const reindex = useCallback(async () => {
    if (settings === undefined || namespace === undefined) return
    setBusy(true)
    try {
      const result = unwrap<DescribeView>((await settings.mutate(namespace, [reindexOp()], revision)) as DescribeView)
      if (!result.ok) {
        setNotice({ kind: 'error', text: isConflict(result.message) ? t('conflict') : result.message })
        await load()
        return
      }
      if (result.value !== undefined) applyDescribe(result.value)
      else await load()
      setNotice({ kind: 'info', text: t('reindex_sent') })
    } catch (error) {
      setNotice({ kind: 'error', text: error instanceof Error ? error.message : String(error) })
    } finally {
      setBusy(false)
    }
  }, [applyDescribe, load, namespace, revision, settings, t])

  const restoreDefaults = useCallback(() => {
    let next: FieldDraft = { ...draft }
    for (const field of fields) next = resetField(field, next)
    setDraft(next)
  }, [draft, fields])

  if (fatal !== undefined) {
    const text =
      fatal === 'no-remote' ? t('namespace_missing').replace('{ns}', SETTINGS_NS) : format(t('load_failed'), { reason: fatal })
    return (
      <div style={box}>
        <h3 style={{ margin: 0, fontSize: 15 }}>{t('title')}</h3>
        <p style={{ ...hintStyle, color: COLORS.error }}>{text}</p>
      </div>
    )
  }

  if (fields.length === 0) {
    return (
      <div style={box}>
        <h3 style={{ margin: 0, fontSize: 15 }}>{t('title')}</h3>
        <p style={{ ...hintStyle, margin: 0 }}>
          {settings === undefined ? t('namespace_missing').replace('{ns}', SETTINGS_NS) : t('loading')}
        </p>
      </div>
    )
  }

  const modeNoteKey = `mode_note_${CHANNEL_MODES.includes(mode) ? mode : 'hybrid'}`

  return (
    <div style={box}>
      <div>
        <h3 style={{ margin: 0, fontSize: 15 }}>{t('title')}</h3>
        <p style={{ ...hintStyle, marginTop: 6 }}>{t('subtitle')}</p>
      </div>

      {notice !== undefined ? (
        <p style={{ ...hintStyle, margin: 0, color: COLORS[notice.kind] }}>{notice.text}</p>
      ) : null}
      {describeView?.writable === false ? (
        <p style={{ ...hintStyle, margin: 0, color: COLORS.error }}>{t('readonly')}</p>
      ) : null}

      <div style={group}>
        <div style={labelStyle}>{t('mode')}</div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
          {CHANNEL_MODES.map((value) => (
            <button
              key={value}
              type="button"
              style={buttonStyle(mode === value, !mutable || busy)}
              disabled={!mutable || busy}
              onClick={() => setValue('mode', value)}
            >
              {t(`mode_${value}`)}
            </button>
          ))}
        </div>
        <div style={hintStyle}>{t(modeNoteKey)}</div>
      </div>

      <div style={group}>
        {fields
          .filter((field) => field.key !== 'mode')
          .map((field) => (
            <div key={field.key} style={row}>
              <label style={labelStyle} htmlFor={`tlembed-${field.key}`}>
                {t(`field_${field.key}`)}
              </label>
              <div>
                {field.type === 'boolean' ? (
                  <input
                    id={`tlembed-${field.key}`}
                    type="checkbox"
                    checked={draft[field.key] === true}
                    disabled={!mutable || busy}
                    onChange={(event) => setValue(field.key, event.target.checked)}
                  />
                ) : (
                  <input
                    id={`tlembed-${field.key}`}
                    style={inputStyle}
                    type={field.type === 'number' ? 'text' : 'text'}
                    inputMode={field.type === 'number' ? 'decimal' : undefined}
                    value={String(draft[field.key] ?? '')}
                    placeholder={field.defaultText ?? ''}
                    disabled={!mutable || busy}
                    onChange={(event) => setValue(field.key, event.target.value)}
                  />
                )}
                {t(`field_${field.key}_hint`) !== `field_${field.key}_hint` ? (
                  <div style={hintStyle}>{t(`field_${field.key}_hint`)}</div>
                ) : null}
              </div>
            </div>
          ))}
      </div>

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
        <button type="button" style={buttonStyle(false, !mutable || busy || !dirty)} disabled={!mutable || busy || !dirty} onClick={() => void save()}>
          {busy ? t('saving') : t('save')}
        </button>
        <button type="button" style={buttonStyle(false, !mutable || busy)} disabled={!mutable || busy} onClick={restoreDefaults}>
          {t('reset')}
        </button>
        <button type="button" style={buttonStyle(false, !mutable || busy)} disabled={!mutable || busy} onClick={() => void reindex()}>
          {busy ? t('reindexing') : t('reindex')}
        </button>
      </div>

      <div style={group}>
        <div style={labelStyle}>{t('status_title')}</div>
        <div style={hintStyle}>{t('status_hint')}</div>
      </div>
    </div>
  )
}
