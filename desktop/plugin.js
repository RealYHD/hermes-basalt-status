/**
 * Basalt Status — desktop half (statusbar chip).
 *
 * Persistent engine monitor: it shows the live state of every Basalt slot
 * (e.g. `idle · ↑ 42% · ↓ 79 tok/s`, plus `· 1 queued` when requests
 * wait) and the model, with per-slot detail in the tooltip. The chip
 * shows prefill progress only (`↑ 42%`); the prefill rate lives in the
 * hover tooltip. Prefill progress is exact, not estimated: Basalt
 * publishes both `prefill_done` and the total `prompt_tokens` on
 * `/slots`, so the percentage is their ratio. Decode rates
 * come straight from the engine's `tok_s`; prefill rates are derived by
 * the backend from `prefill_done` over the request's `started` (the
 * engine publishes no live prefill rate), and a bare `↑` / `↓` marks a
 * slot whose first chunk / first token has not landed yet. It never claims which
 * slot belongs to which session — Basalt does not expose that binding — so
 * the chip only ever reports what the engine itself publishes.
 *
 * Polls the plugin's gateway backend (ctx.rest → /api/plugins/basalt-status/)
 * once per second; the backend de-duplicates its Basalt reads with a short
 * TTL cache, so extra tabs cost the engine nothing.
 *
 * The agent side only stamps Basalt's native session header (session
 * affinity → warm K/V); this half is a dumb renderer. It never touches the
 * transcript, never edits Hermes source, and stays mounted (showing
 * `basalt unreachable`) while its backend is down so polling can recover.
 *
 * Install: <hermes home>/desktop-plugins/basalt-status/plugin.js, or ship it
 * as the unified package half at <hermes home>/plugins/<id>/desktop/plugin.js.
 * After installing, check the in-app toggle under Settings → Plugins (the
 * desktop enable decision is per-device and separate from the gateway's
 * plugins.enabled), then reload the page / app.
 */

import { cn, Tip, usePluginI18n, useQuery } from '@hermes/plugin-sdk'
import { jsx } from 'react/jsx-runtime'

const ID = 'basalt-status'
const POLL_MS = 1000
// Consecutive failed polls before stale data is replaced by the
// `basalt unreachable` placeholder (see StatusChip): at the 1 s interval
// this is ~3 s of failing — long enough to ride out a blip, short enough
// that a disabled/unmounted backend does not linger stale. The chip is
// never unmounted on failure; polling continues (see below) so it comes
// back on its own when the backend/engine returns.
const STALE_AFTER_ERRORS = 3

function fmtNum(n) {
  const v = Number(n || 0)
  return v >= 1000 ? `${(v / 1000).toFixed(1)}k` : String(Math.round(v))
}

function fmtRate(n) {
  const v = Number(n || 0)
  return v >= 1000 ? `${(v / 1000).toFixed(1)}k tok/s` : `${Math.round(v)} tok/s`
}

function isPrefill(s) {
  return s.state === 'prefill' || s.state === 'prefilling'
}

// Prefill progress as a whole percentage, clamped to 0–100 (a cached
// prompt can complete in one jump). Null when the server supplied
// neither number — the caller shows a bare ↑. An explicit 0 is a real
// measurement and returns 0, not null.
function prefillPct(s) {
  if (s.prompt_tokens == null || s.prefill_done == null) return null
  const prompt = Number(s.prompt_tokens)
  const done = Number(s.prefill_done)
  if (!(prompt > 0)) return null
  return Math.max(0, Math.min(100, Math.round((done / prompt) * 100)))
}

function slotLabel(s) {
  const id = s && s.id != null ? s.id : '?'
  let p = `slot ${id}: ${s.state || (s.busy ? 'busy' : 'idle')}`
  // Null means the server did not supply the number: omit the segment.
  // An explicit 0 is a measurement and shows as 0.
  if (s.prefill_tok_s != null) p += ` · ↑ ${fmtRate(s.prefill_tok_s)}`
  if (s.tok_s != null) p += ` · ↓ ${fmtRate(s.tok_s)}`
  if (s.generated != null && s.max_tokens != null && s.max_tokens > 0) {
    p += ` · ${fmtNum(s.generated)}/${fmtNum(s.max_tokens)} tok`
  } else if (s.prompt_tokens != null && s.prefill_done != null && s.prompt_tokens > 0
      && (s.generated == null || s.generated === 0)) {
    const pct = prefillPct(s)
    p += ` · prefill ${fmtNum(s.prefill_done)}/${fmtNum(s.prompt_tokens)}${pct != null ? ` (${pct}%)` : ''}`
  }
  if (s.ctx_used != null && s.n_ctx != null && s.n_ctx > 0) {
    p += ` · ctx ${Math.round((s.ctx_used / s.n_ctx) * 100)}%`
  }
  return p
}

// Chip segment for one slot: the live rate, not the state word. The
// arrow says which direction tokens are moving: ↑ prefill (prompt in,
// progress as prefill_done / prompt_tokens — the rate itself is in the
// tooltip, or a bare ↑ before the first 2048-token chunk lands),
// ↓ decoding (the engine's tok_s, or a bare ↓ before the first token).
// Idle stays idle.
function slotChipText(s) {
  if (isPrefill(s)) {
    // Chip: progress only — `↑ 42%` (bare ↑ before the first chunk).
    // The prefill rate stays in the hover tooltip, not on the chip.
    const pct = prefillPct(s)
    return pct != null ? `↑ ${pct}%` : '↑'
  }
  const tokS = s.tok_s
  if (s.busy && tokS != null) return `↓ ${fmtRate(tokS)}`
  if (s.busy) return '↓'
  return s.state || 'idle'
}

function buildTip(d) {
  const parts = (Array.isArray(d.slots) ? d.slots : []).map(slotLabel)
  parts.push(`queued ${Number(d.queued || 0)}`)
  if (d.model) parts.push(String(d.model))
  return parts.join(' · ')
}

// A 401/403 from the gateway means the client's session cookie is gone
// (expired access token; silent re-login did not complete) — the backend
// was never reached, so this is NOT a dead engine. `ctx.rest` throws an
// Error carrying `statusCode` (api-transport.ts), with the status also
// leading its message; accept either shape.
function isAuthError(error) {
  if (!error) return false
  if (error.statusCode === 401 || error.statusCode === 403) return true
  const msg = String(error.message || error)
  return /^(401|403)\b/.test(msg) || msg.includes('"reason":"no_cookie"') || msg.includes('unauthenticated')
}

function StatusChip({ rest }) {
  const t = usePluginI18n(ID)
  const chipClass = cn(
    'inline-flex h-full items-center gap-1 px-1.5 text-[0.6875rem]',
    'text-(--ui-text-tertiary)',
  )

  // Persistent monitor: poll always. The backend de-duplicates engine reads,
  // so idle polling is not a load on the engine. The readout is engine-wide,
  // not per-session — one query serves every focused session and every tab.
  const { data, isError, error, errorUpdateCount } = useQuery({
    queryKey: [ID, 'engine-state'],
    queryFn: () => rest('/state'),
    enabled: true,
    refetchInterval: POLL_MS,
    // Critical: TanStack Query pauses `refetchInterval` after an error
    // unless this is set. Without it, one failed poll (gateway / Basalt
    // restarting) stops polling forever and the chip never comes back,
    // even after the backend recovers. Keep polling in the background
    // too, so a hidden window does not freeze the chip either.
    continueRefetchIntervalOnError: true,
    refetchIntervalInBackground: true,
    retry: 0,
    staleTime: 0,
  })

  // Initial load only: nothing to render yet. Once a poll has failed we
  // render the placeholder below instead of returning null, so the
  // status-bar slot (and this polling component) stays mounted.
  if (!data && !isError) return null
  // The host scopes plugin REST to the FOCUSED agent's profile. When that
  // profile has the plugin disabled, the route fails — and react-query
  // would otherwise keep the last successful payload on screen forever (a
  // frozen chip). Show the last good data for a few failures, then the
  // `basalt unreachable` placeholder — never stale data, never unmount.
  // A reachable backend reporting a dead engine is NOT a query error — it
  // already renders "basalt unreachable" via `unreachable` below.
  if (isError && (!data || errorUpdateCount >= STALE_AFTER_ERRORS)) {
    // Auth expiry is the common false alarm: every API call 401s, so the
    // backend never ran. Say so on the chip and point at the fix on hover,
    // instead of blaming Basalt. Polling continues either way.
    if (isAuthError(error)) {
      return jsx(Tip, {
        label: t('signInTip'),
        children: jsx('span', { className: chipClass, children: t('signInRequired') }),
      })
    }
    return jsx(Tip, {
      label: t('unreachableTip'),
      children: jsx('span', { className: chipClass, children: t('unreachable') }),
    })
  }
  const d = data.detail || {}
  const slots = Array.isArray(d.slots) ? d.slots : []
  const errors = Array.isArray(d.errors) ? d.errors : []
  const queued = Number(d.queued || 0)

  let text
  const unreachable = !slots.length && !Number(d.slots_total || 0) && errors.length > 0
  if (unreachable) {
    text = t('unreachable')
  } else if (d.waking) {
    text = t('waking')
  } else if (slots.length) {
    text = slots.map(slotChipText).join(' · ')
    if (queued > 0) text += ` · ${t('queuedTail', queued)}`
  } else {
    // Reachable but no slot rows: fall back to the readiness count.
    text = t('slotsReady', { ready: Number(d.slots_ready || 0), total: Number(d.slots_total || 0) })
  }

  return jsx(Tip, {
    label: unreachable ? t('unreachableTip') : buildTip(d),
    children: jsx('span', { className: chipClass, children: text }),
  })
}

export default {
  id: ID, // must match the folder name
  name: 'Basalt Status',
  description: 'Persistent statusbar chip: the live tok/s of each Basalt slot (↑ prefill, ↓ decode), queue depth, and model.',
  register(ctx) {
    // Ship our own strings; `usePluginI18n` resolves them against the active
    // locale, falling back to `en`, then the raw key.
    ctx.i18n.register({
      en: {
        waking: 'waking model',
        queuedTail: (n) => `${n} queued`,
        slotsReady: ({ ready, total }) => `${ready}/${total} local slots ready`,
        unreachable: 'basalt unreachable',
        unreachableTip: 'The Basalt Status backend could not read the engine (Basalt may be restarting). Polling continues — the chip recovers on its own.',
        signInRequired: 'sign in required',
        signInTip: 'Your gateway session expired and silent sign-in did not complete, so the backend was never reached — this is not Basalt. Sign in again (Settings → Gateway, or reload the browser tab and sign in) and the chip resumes polling automatically.',
      },
    })

    const rest = (path, opts) => ctx.rest(path, opts)
    ctx.register({
      id: 'chip',
      area: 'statusBar.right',
      order: 130,
      render: () => jsx(StatusChip, { rest }),
    })
  },
}