// Minimal Chrome DevTools Protocol access for the one thing page CSP blocks: evaluating
// arbitrary expressions. Attach -> Runtime.evaluate -> detach, so the debugger is never
// left attached to a user tab.
import { ERR, PilotError } from './protocol.js'

function describeAttachError(raw) {
  if (/another debugger is already attached/i.test(raw)) {
    return new PilotError(
      ERR.PAGE_ERROR,
      'DevTools is already attached to this tab, so pilot_eval cannot use the protocol. Close DevTools for this tab and retry.'
    )
  }
  if (/cannot access|chrome:\/\/|extension|not allowed/i.test(raw)) {
    return new PilotError(
      ERR.PAGE_ERROR,
      `this page does not allow protocol access (${raw}). Browser-internal pages are off limits.`
    )
  }
  return new PilotError(ERR.PAGE_ERROR, `cannot attach the debugger: ${raw}`)
}

/**
 * Evaluate `expression` in the page's main world.
 * `allowUnsafeEvalBlockedByCSP` is what makes this work on pages with a strict script-src.
 */
export async function evaluateInPage({ tabId, expression, userGesture = true }) {
  const target = { tabId }
  const source = String(expression ?? '')
  if (!source.trim()) throw new PilotError(ERR.BAD_PARAMS, 'expression is empty')

  let attached = false
  try {
    await chrome.debugger.attach(target, '1.3')
    attached = true
  } catch (error) {
    throw describeAttachError(String(error?.message || error))
  }

  try {
    const response = await chrome.debugger.sendCommand(target, 'Runtime.evaluate', {
      expression: source,
      returnByValue: true,
      awaitPromise: true,
      userGesture,
      allowUnsafeEvalBlockedByCSP: true,
      timeout: 8000
    })
    if (response?.exceptionDetails) {
      const detail = response.exceptionDetails
      const message =
        detail.exception?.description || detail.exception?.value || detail.text || 'evaluation threw'
      throw new PilotError('PAGE_ERROR', String(message).split('\n')[0])
    }
    const remote = response?.result ?? {}
    let value = remote.value
    if (value === undefined) {
      if (remote.type === 'undefined') value = null
      else if (remote.unserializableValue !== undefined) value = remote.unserializableValue
      else if (remote.description !== undefined) value = remote.description
      else value = null
    }
    return {
      value,
      type: remote.type ?? 'undefined',
      json: JSON.stringify(value ?? null, null, 2)
    }
  } catch (error) {
    if (error instanceof PilotError) throw error
    throw new PilotError(ERR.PAGE_ERROR, `evaluation failed: ${error?.message || error}`)
  } finally {
    if (attached) {
      try {
        await chrome.debugger.detach(target)
      } catch {
        /* tab closed or already detached */
      }
    }
  }
}
