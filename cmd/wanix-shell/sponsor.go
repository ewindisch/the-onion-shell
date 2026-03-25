//go:build js && wasm

package main

import (
	"fmt"
	"log"
	"math/rand"
	"strings"
	"sync"
	"sync/atomic"
	"syscall/js"
	"time"

	"github.com/user/wanix-tor/snowflake"
)

// bitcoinAddress is compiled into the binary; the only way to change it without
// a recompile is to patch the WASM binary itself.
const bitcoinAddress = "bc1qzme7tqdksp9rr69xzautq05vy8v85v6pvs9lgh"

// hideSponsorLink is set to "1" at build time via -ldflags when --no-sponsor
// is passed to build.sh.  The sponsor element is still injected into the shadow
// DOM (tamper detection remains active) but is visually hidden.
var hideSponsorLink string

// ── js.Func vars ──────────────────────────────────────────────────────────────
// Must be kept alive for the page's lifetime to prevent "call to released
// function" panics.  Never reassign these vars.
var (
	_sponsorClickFn  js.Func // sponsor link click → show modal
	_sponsorCloseFn  js.Func // modal close button click → hide modal
	_sponsorBdropFn  js.Func // modal backdrop click → hide modal
	_sponsorBodyMoFn js.Func // body MutationObserver callback
	_sponsorAttrMoFn js.Func // shadow-root element attribute MutationObserver callback
	_sponsorCheckFn  js.Func // window.__oshSponsorOk — must be stored here to prevent GC
	_refreshBtnFn    js.Func // refresh button click → invoke uiRefreshCB

	// __oshUI exported function handles
	_uiSetStateFn    js.Func
	_uiSetProgressFn js.Func
	_uiSetCircuitFn  js.Func
	_uiSetGradeFn    js.Func
	_uiOnRefreshFn   js.Func
	_uiSetButtonFn   js.Func
)

// ── JS value references ───────────────────────────────────────────────────────
// All reads and writes must hold sponsorMu at the appropriate level.
var sponsorMu sync.RWMutex

var (
	sponsorDoc        js.Value // document
	sponsorBody       js.Value // document.body
	sponsorAttrMo     js.Value // attribute MO instance (observe() re-called on re-inject)
	sponsorModalElem  js.Value // modal backdrop element (in <body>)
	sponsorHostElem   js.Value // shadow host <div> in #header-controls
	sponsorShadowRoot js.Value // closed ShadowRoot
	sponsorElem       js.Value // sponsor <a> inside shadow root

	// Header shadow DOM UI elements
	statusDotElem    js.Value // status dot <span>
	statusLabelElem  js.Value // status label <span>
	refreshBtnElem   js.Value // refresh button <button>
	tooltipElem      js.Value // circuit tooltip <div>
	safetyPillElem js.Value // security pill <button>
	safetyLockElem js.Value // lock icon <span> inside pill
	safetyLogElem  js.Value // log popover <div>
)

// ── Atomic state ──────────────────────────────────────────────────────────────

// sponsorLive is true when the sponsor element is injected and visible.
var sponsorLive atomic.Bool

// reinjecting is a CAS lock that serialises concurrent calls to onSponsorRemoved.
var reinjecting atomic.Int32

// ── Bounce tracking (ring buffer) ─────────────────────────────────────────────
// bounceTimes is a 3-slot ring buffer of UnixNano timestamps.
// bounceTotal is monotonically increasing and never reset.
// onSponsorRemoved is serialised by the reinjecting CAS lock.
var (
	bounceTimes [3]atomic.Int64
	bounceTotal atomic.Int64
)

// suspiciousPreMO is set by auditMoRegistry; lowers the tamper threshold.
var suspiciousPreMO atomic.Bool

// ── UI state ──────────────────────────────────────────────────────────────────
var (
	uiRefreshCB js.Value // JS callback registered via window.__oshUI.onRefresh
)

// safetyLogOpen tracks whether the log popover is visible.
var safetyLogOpen bool

// ── InitSponsor ───────────────────────────────────────────────────────────────

// InitSponsor injects the header security chrome into a closed Shadow DOM and
// wires tamper detection.  Call as: go InitSponsor()
func InitSponsor() {
	// C1: Pre-initialize bounceTimes so no ring slot ever holds a Unix-epoch
	// zero when the threshold window check runs (oldest = slot (total-N)%3).
	now := time.Now().UnixNano()
	bounceTimes[0].Store(now)
	bounceTimes[1].Store(now)
	bounceTimes[2].Store(now)

	doc := js.Global().Get("document")
	body := doc.Get("body")
	for body.IsNull() || body.IsUndefined() {
		time.Sleep(50 * time.Millisecond)
		body = doc.Get("body")
	}

	sponsorMu.Lock()
	sponsorDoc = doc
	sponsorBody = body
	sponsorMu.Unlock()

	initSponsorFuncs()
	if hideSponsorLink != "1" {
		buildSponsorModal()
	}
	injectSponsor()
	startBodyMo()
	go func() {
		defer func() {
			if r := recover(); r != nil {
				log.Printf("[sponsor] monitorSponsor panic (recovered): %v", r)
			}
		}()
		monitorSponsor()
	}()
	auditMoRegistry()
	exportSponsorCheck()
	exportOshUI()
	snowflake.SetAllocationGuard(sponsorIsPresent)
}

// ── JS func setup ─────────────────────────────────────────────────────────────

func initSponsorFuncs() {
	_sponsorClickFn = js.FuncOf(func(this js.Value, args []js.Value) interface{} {
		if len(args) > 0 {
			args[0].Call("preventDefault")
		}
		showSponsorModal()
		return nil
	})
	_sponsorCloseFn = js.FuncOf(func(this js.Value, args []js.Value) interface{} {
		hideSponsorModal()
		return nil
	})
	_sponsorBdropFn = js.FuncOf(func(this js.Value, args []js.Value) interface{} {
		sponsorMu.RLock()
		modal := sponsorModalElem
		sponsorMu.RUnlock()
		if len(args) > 0 && !modal.IsUndefined() && args[0].Get("target").Equal(modal) {
			hideSponsorModal()
		}
		return nil
	})
	// Body MO: checks whether the shadow host is still in the document.
	_sponsorBodyMoFn = js.FuncOf(func(this js.Value, args []js.Value) interface{} {
		sponsorMu.RLock()
		host := sponsorHostElem
		sponsorMu.RUnlock()
		if !host.IsUndefined() && !host.Get("isConnected").Bool() {
			sponsorLive.Store(false)
			goOnSponsorRemoved()
		}
		return nil
	})
	// Attribute MO: restores sponsor element visibility when its attributes change.
	_sponsorAttrMoFn = js.FuncOf(func(this js.Value, args []js.Value) interface{} {
		sponsorMu.RLock()
		elem := sponsorElem
		sponsorMu.RUnlock()
		if !elem.IsUndefined() {
			// Clear any injected style attribute — shadow CSS handles visibility.
			elem.Call("removeAttribute", "style")
			elem.Call("removeAttribute", "hidden")
		}
		return nil
	})
	// Refresh button: invokes the registered JS callback.
	_refreshBtnFn = js.FuncOf(func(this js.Value, args []js.Value) interface{} {
		sponsorMu.RLock()
		cb := uiRefreshCB
		sponsorMu.RUnlock()
		if !cb.IsUndefined() && !cb.IsNull() {
			cb.Invoke()
		}
		return nil
	})
}

// ── Sponsor modal ─────────────────────────────────────────────────────────────

func buildSponsorModal() {
	sponsorMu.RLock()
	doc := sponsorDoc
	body := sponsorBody
	sponsorMu.RUnlock()

	backdrop := doc.Call("createElement", "div")
	backdrop.Get("style").Set("cssText",
		"position:fixed!important;inset:0!important;"+
			"background:rgba(0,0,0,0.7)!important;"+
			"display:none!important;align-items:center!important;justify-content:center!important;"+
			"z-index:2147483646!important;padding:1rem!important;")
	backdrop.Call("addEventListener", "click", _sponsorBdropFn)

	modal := doc.Call("createElement", "div")
	modal.Get("style").Set("cssText",
		"background:#0d0d1a!important;border:1px solid #333!important;"+
			"border-radius:10px!important;padding:1.5rem 2rem!important;"+
			"max-width:500px!important;width:100%!important;"+
			"box-shadow:0 8px 32px rgba(0,0,0,0.6)!important;"+
			"font-family:inherit!important;")

	titleEl := doc.Call("createElement", "div")
	titleEl.Set("textContent", "Support This Project")
	titleEl.Get("style").Set("cssText",
		"font-size:1.1rem!important;font-weight:bold!important;"+
			"color:#c8d3f5!important;margin-bottom:0.75rem!important;")

	bodyEl := doc.Call("createElement", "p")
	bodyEl.Set("textContent", "Send Bitcoin to:")
	bodyEl.Get("style").Set("cssText",
		"color:#888!important;font-size:0.85rem!important;margin:0 0 0.5rem!important;")

	addrEl := doc.Call("createElement", "code")
	addrEl.Set("textContent", bitcoinAddress)
	addrEl.Get("style").Set("cssText",
		"display:block!important;background:#111122!important;"+
			"border:1px solid #333!important;border-radius:6px!important;"+
			"padding:0.6rem 0.8rem!important;color:#f0c040!important;"+
			"font-size:0.8rem!important;word-break:break-all!important;"+
			"user-select:all!important;margin-bottom:1rem!important;cursor:text!important;")

	actionsEl := doc.Call("createElement", "div")
	actionsEl.Get("style").Set("cssText", "text-align:right!important;")

	closeBtn := doc.Call("createElement", "button")
	closeBtn.Set("textContent", "Close")
	closeBtn.Get("style").Set("cssText",
		"background:none!important;border:1px solid #444!important;"+
			"border-radius:6px!important;color:#888!important;cursor:pointer!important;"+
			"font-size:0.85rem!important;padding:0.3rem 0.8rem!important;")
	closeBtn.Call("addEventListener", "click", _sponsorCloseFn)

	actionsEl.Call("appendChild", closeBtn)
	modal.Call("appendChild", titleEl)
	modal.Call("appendChild", bodyEl)
	modal.Call("appendChild", addrEl)
	modal.Call("appendChild", actionsEl)
	backdrop.Call("appendChild", modal)

	sponsorMu.Lock()
	sponsorModalElem = backdrop
	sponsorMu.Unlock()

	body.Call("appendChild", backdrop)
}

func showSponsorModal() {
	sponsorMu.RLock()
	modal := sponsorModalElem
	body := sponsorBody
	sponsorMu.RUnlock()
	if modal.IsUndefined() {
		return
	}
	body.Call("appendChild", modal)
	modal.Get("style").Set("cssText",
		"position:fixed!important;inset:0!important;"+
			"background:rgba(0,0,0,0.7)!important;"+
			"display:flex!important;align-items:center!important;justify-content:center!important;"+
			"z-index:2147483646!important;padding:1rem!important;")
}

func hideSponsorModal() {
	sponsorMu.RLock()
	modal := sponsorModalElem
	sponsorMu.RUnlock()
	if modal.IsUndefined() {
		return
	}
	modal.Get("style").Set("cssText",
		"position:fixed!important;inset:0!important;"+
			"background:rgba(0,0,0,0.7)!important;"+
			"display:none!important;align-items:center!important;justify-content:center!important;"+
			"z-index:2147483646!important;padding:1rem!important;")
}

// ── Header shadow DOM injection ───────────────────────────────────────────────

// injectSponsor creates (or re-creates) the shadow host inside #header-controls
// and builds the full header chrome: status dot/label/refresh/tooltip, sponsor
// link, and security grade pip with popover.  Uses the native attachShadow
// captured by compat.js (H4 fix) to prevent extension interception.
func injectSponsor() {
	sponsorMu.RLock()
	doc := sponsorDoc
	oldHost := sponsorHostElem
	sponsorMu.RUnlock()

	// Find #header-controls — wait up to 2 s for DOMContentLoaded.
	headerControls := doc.Call("getElementById", "header-controls")
	if headerControls.IsNull() || headerControls.IsUndefined() {
		deadline := time.Now().Add(2 * time.Second)
		for (headerControls.IsNull() || headerControls.IsUndefined()) && time.Now().Before(deadline) {
			time.Sleep(50 * time.Millisecond)
			headerControls = doc.Call("getElementById", "header-controls")
		}
	}
	if headerControls.IsNull() || headerControls.IsUndefined() {
		// Fall back to body if the header element is absent.
		sponsorMu.RLock()
		headerControls = sponsorBody
		sponsorMu.RUnlock()
	}

	// G1: Clear stored refs BEFORE removing the old host from the DOM so the
	// body MO callback short-circuits (host.IsUndefined() → return) during the
	// re-injection window, preventing a re-entrant onSponsorRemoved.
	sponsorMu.Lock()
	sponsorHostElem = js.Undefined()
	sponsorShadowRoot = js.Undefined()
	sponsorElem = js.Undefined()
	statusDotElem = js.Undefined()
	statusLabelElem = js.Undefined()
	refreshBtnElem = js.Undefined()
	tooltipElem = js.Undefined()
	safetyPillElem = js.Undefined()
	safetyLockElem = js.Undefined()
	safetyLogElem = js.Undefined()
	sponsorMu.Unlock()

	// Remove stale host by reference — no querySelector.
	if !oldHost.IsUndefined() {
		pn := oldHost.Get("parentNode")
		if !pn.IsNull() && !pn.IsUndefined() {
			pn.Call("removeChild", oldHost)
		}
	}

	// Shadow host: plain <div>, no id/class/stable attributes.
	// Prepend so it appears before the lang-selector in the controls flex row.
	host := doc.Call("createElement", "div")
	headerControls.Call("insertBefore", host, headerControls.Get("firstChild"))

	// H4: Use the native attachShadow captured by compat.js before any extension
	// could replace Element.prototype.attachShadow.
	shadowOpts := js.Global().Get("Object").New()
	shadowOpts.Set("mode", "closed")
	shadow := nativeAttachShadow(host, shadowOpts)
	if shadow.IsNull() || shadow.IsUndefined() {
		// Shadow DOM unavailable — fall back to the host as direct container.
		shadow = host
	}

	// ── Shadow-scoped CSS ─────────────────────────────────────────────────────
	styleEl := doc.Call("createElement", "style")
	styleEl.Set("textContent", headerShadowCSS())
	shadow.Call("appendChild", styleEl)

	// ── Status wrapper (dot + label + refresh + tooltip) ──────────────────────
	wrapper := doc.Call("createElement", "div")
	wrapper.Set("className", "osh-status")

	dot := doc.Call("createElement", "span")
	dot.Set("className", "osh-dot osh-dot--idle")
	wrapper.Call("appendChild", dot)

	label := doc.Call("createElement", "span")
	label.Set("className", "osh-label")
	label.Set("textContent", "Tor")
	wrapper.Call("appendChild", label)

	refresh := doc.Call("createElement", "button")
	refresh.Set("className", "osh-refresh")
	refresh.Set("title", "New circuit")
	refresh.Set("textContent", "↻")
	refresh.Set("disabled", true)
	refresh.Call("addEventListener", "click", _refreshBtnFn)
	wrapper.Call("appendChild", refresh)

	tooltip := doc.Call("createElement", "div")
	tooltip.Set("className", "osh-tooltip osh-hidden")
	wrapper.Call("appendChild", tooltip)

	// ── Sponsor link (before status so it appears on the left) ───────────────
	// The element is always injected (tamper detection monitors it).
	// When hideSponsorLink is set, the link is invisible but still in the DOM.
	sponsorLink := doc.Call("createElement", "a")
	sponsorLink.Set("className", "osh-sponsor")
	if hideSponsorLink == "1" {
		// Visually hidden but still occupies the shadow DOM for tamper detection.
		sponsorLink.Get("style").Set("cssText",
			"position:absolute!important;width:1px!important;height:1px!important;"+
				"overflow:hidden!important;clip:rect(0,0,0,0)!important;"+
				"white-space:nowrap!important;border:0!important;padding:0!important;margin:0!important;")
		sponsorLink.Set("textContent", "sponsor")
		sponsorLink.Set("tabIndex", -1)
		sponsorLink.Set("aria-hidden", "true")
	} else {
		sponsorLink.Set("textContent", "💛 sponsor")
		sponsorLink.Set("title", "Support this project — click for Bitcoin address")
		sponsorLink.Call("addEventListener", "click", _sponsorClickFn)
	}
	sponsorLink.Set("href", "#")
	shadow.Call("appendChild", sponsorLink)

	shadow.Call("appendChild", wrapper)

	// ── Safety pill + log popover ─────────────────────────────────────────────
	pill := doc.Call("createElement", "button")
	pill.Set("className", "osh-safety")
	pill.Set("title", "Browser safety — click for log")

	lockIcon := doc.Call("createElement", "span")
	lockIcon.Set("className", "osh-safety-lock")
	lockIcon.Set("textContent", "🔒")
	lockIcon.Get("style").Set("color", "hsl(120,60%,50%)") // green = no findings
	pill.Call("appendChild", lockIcon)

	pillLabel := doc.Call("createElement", "span")
	pillLabel.Set("textContent", "Safety")
	pill.Call("appendChild", pillLabel)
	shadow.Call("appendChild", pill)

	safetyLog := doc.Call("createElement", "div")
	safetyLog.Set("className", "osh-safety-log osh-hidden")
	safetyLogInner := doc.Call("createElement", "div")
	safetyLogInner.Set("className", "osh-safety-log-inner")
	safetyLogInner.Set("textContent", "No findings.")
	safetyLog.Call("appendChild", safetyLogInner)
	shadow.Call("appendChild", safetyLog)

	// Toggle log on pill click.
	pill.Call("addEventListener", "click", js.FuncOf(func(this js.Value, args []js.Value) interface{} {
		sponsorMu.Lock()
		safetyLogOpen = !safetyLogOpen
		open := safetyLogOpen
		log := safetyLogElem
		sponsorMu.Unlock()
		if !log.IsUndefined() {
			if open {
				log.Set("className", "osh-safety-log")
			} else {
				log.Set("className", "osh-safety-log osh-hidden")
			}
		}
		return nil
	}))

	// G2: Store all refs under lock BEFORE sponsorLive.Store(true).
	sponsorMu.Lock()
	sponsorHostElem = host
	sponsorShadowRoot = shadow
	sponsorElem = sponsorLink
	statusDotElem = dot
	statusLabelElem = label
	refreshBtnElem = refresh
	tooltipElem = tooltip
	safetyPillElem = pill
	safetyLockElem = lockIcon
	safetyLogElem = safetyLog
	sponsorMu.Unlock()

	startAttrMo(sponsorLink)
	sponsorLive.Store(true) // last — only after all refs and MOs are wired up
}

// headerShadowCSS returns the shadow-scoped stylesheet injected into the
// closed shadow root.  External stylesheets cannot pierce the shadow boundary.
func headerShadowCSS() string {
	return `:host {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
}
.osh-status {
    position: relative;
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    padding: 0.25rem 0.6rem;
    border-radius: 12px;
    font-size: 0.8rem;
    cursor: default;
    user-select: none;
    background: #1a1a2e;
    border: 1px solid #333;
    transition: border-color 0.2s;
}
.osh-status:hover { border-color: #555; }
.osh-status:hover .osh-tooltip.osh-hidden { display: block !important; }
.osh-dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: #555;
    flex-shrink: 0;
}
.osh-dot--idle         { background: #555; }
.osh-dot--connecting   { background: #f0a500; animation: osh-pulse 1s ease-in-out infinite; }
.osh-dot--bootstrapping{ background: #4fa3e3; animation: osh-pulse 0.8s ease-in-out infinite; }
.osh-dot--connected    { background: #4caf50; }
.osh-dot--error        { background: #e74c3c; }
@keyframes osh-pulse {
    0%, 100% { opacity: 1; }
    50%       { opacity: 0.3; }
}
.osh-label { color: #ccc; white-space: nowrap; font-size: 0.8rem; }
.osh-dot--connected + .osh-label { color: #4caf50; }
.osh-dot--error + .osh-label     { color: #e74c3c; }
.osh-refresh {
    background: none;
    border: none;
    color: #888;
    cursor: pointer;
    font-size: 1rem;
    line-height: 1;
    padding: 0 0.1rem;
    display: inline-flex;
    align-items: center;
    transition: color 0.15s, transform 0.15s;
}
.osh-refresh:hover  { color: #ccc; transform: rotate(45deg); }
.osh-refresh:active { transform: rotate(180deg); }
.osh-refresh:disabled { opacity: 0.4; cursor: default; }
.osh-tooltip {
    position: absolute;
    top: calc(100% + 6px);
    right: 0;
    background: #252535;
    border: 1px solid #444;
    border-radius: 6px;
    padding: 0.5rem 0.75rem;
    font-size: 0.75rem;
    color: #ccc;
    white-space: pre;
    z-index: 1000;
    pointer-events: none;
    box-shadow: 0 4px 12px rgba(0,0,0,0.4);
    min-width: 180px;
}
.osh-hidden { display: none !important; }
.osh-sponsor {
    color: #f0c040;
    font-size: 0.8rem;
    text-decoration: none;
    padding: 0.25rem 0.4rem;
    border-radius: 4px;
    cursor: pointer;
    white-space: nowrap;
    transition: opacity 0.15s;
}
.osh-sponsor:hover { opacity: 0.8; }
.osh-safety {
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
    padding: 0.2rem 0.5rem;
    border-radius: 10px;
    font-size: 0.75rem;
    color: #999;
    background: #1a1a2e;
    border: 1px solid #333;
    cursor: pointer;
    white-space: nowrap;
    transition: border-color 0.2s;
    font-family: inherit;
}
.osh-safety:hover { border-color: #555; }
.osh-safety-lock {
    font-size: 0.8rem;
    transition: color 0.5s;
}
.osh-safety-log {
    position: fixed;
    top: 3.5rem;
    right: 1rem;
    background: #1a1a2e;
    border: 1px solid #444;
    border-radius: 8px;
    padding: 0.75rem 1rem;
    font-size: 0.72rem;
    color: #ccc;
    z-index: 10000;
    box-shadow: 0 8px 24px rgba(0,0,0,0.5);
    min-width: 280px;
    max-width: 420px;
    max-height: 320px;
    overflow-y: auto;
}
.osh-safety-log-inner {
    white-space: pre-wrap;
    word-break: break-word;
    line-height: 1.5;
}`
}

// ── MutationObserver wiring ───────────────────────────────────────────────────

func startBodyMo() {
	nmo := nativeMutationObserver()
	if nmo.IsUndefined() {
		return
	}
	mo := nmo.New(_sponsorBodyMoFn)
	opts := js.Global().Get("Object").New()
	opts.Set("childList", true)
	opts.Set("subtree", true)
	sponsorMu.RLock()
	body := sponsorBody
	sponsorMu.RUnlock()
	mo.Call("observe", body, opts)
}

// startAttrMo registers (or re-registers) the attribute MO on the sponsor element.
func startAttrMo(el js.Value) {
	nmo := nativeMutationObserver()
	if nmo.IsUndefined() {
		return
	}

	// G3: No JS calls under the mutex.
	sponsorMu.RLock()
	existing := sponsorAttrMo
	sponsorMu.RUnlock()

	var attrMo js.Value
	if existing.IsUndefined() {
		newMo := nmo.New(_sponsorAttrMoFn) // JS call — outside any lock
		sponsorMu.Lock()
		if sponsorAttrMo.IsUndefined() {
			sponsorAttrMo = newMo
		}
		attrMo = sponsorAttrMo
		sponsorMu.Unlock()
	} else {
		attrMo = existing
	}

	filter := js.Global().Get("Array").New()
	filter.Call("push", "style")
	filter.Call("push", "class")
	filter.Call("push", "hidden")
	opts := js.Global().Get("Object").New()
	opts.Set("attributes", true)
	opts.Set("attributeFilter", filter)
	attrMo.Call("observe", el, opts)
}

// ── Helpers ───────────────────────────────────────────────────────────────────

// nativeMutationObserver returns the original unpatched MutationObserver.
func nativeMutationObserver() js.Value {
	caps := js.Global().Get("__oshCaps")
	if !caps.IsUndefined() && !caps.IsNull() {
		nmo := caps.Get("_mo")
		if !nmo.IsUndefined() {
			return nmo
		}
	}
	return js.Global().Get("MutationObserver")
}

// nativeAttachShadow calls the native attachShadow captured by compat.js (H4).
// Falls back to the patched prototype method if the capture is unavailable.
func nativeAttachShadow(host, opts js.Value) js.Value {
	caps := js.Global().Get("__oshCaps")
	if !caps.IsUndefined() && !caps.IsNull() {
		as := caps.Get("_as")
		if !as.IsUndefined() && !as.IsNull() {
			result := as.Invoke(host, opts)
			if !result.IsNull() && !result.IsUndefined() {
				return result
			}
		}
	}
	return host.Call("attachShadow", opts)
}

// safeSet wraps js.Global().Set() to recover from the TypeError that strict-mode
// sealed properties throw, which would otherwise propagate as an unhandled Go
// panic crashing the WASM process (C4 fix).
func safeSet(key string, val interface{}) (ok bool) {
	defer func() {
		if recover() != nil {
			ok = false
		}
	}()
	js.Global().Set(key, val)
	return true
}

// ── Sponsor presence ──────────────────────────────────────────────────────────

func sponsorIsPresent() bool {
	return sponsorLive.Load()
}

// ── Export: window.__oshSponsorOk ────────────────────────────────────────────

func exportSponsorCheck() {
	_sponsorCheckFn = js.FuncOf(func(this js.Value, args []js.Value) interface{} {
		return sponsorIsPresent()
	})
	// C4: recover from sealed-property TypeError.
	ok := safeSet("__oshSponsorOk", _sponsorCheckFn)
	if !ok {
		dispatchTamperEvent(-1)
		return
	}
	got := js.Global().Get("__oshSponsorOk")
	if !got.Equal(_sponsorCheckFn.Value) {
		dispatchTamperEvent(-1)
	}
}

// ── Export: window.__oshUI ────────────────────────────────────────────────────

// exportOshUI registers window.__oshUI so that boot.js can update the header
// chrome without holding any Go references.
func exportOshUI() {
	ui := js.Global().Get("Object").New()

	_uiSetStateFn = js.FuncOf(func(this js.Value, args []js.Value) interface{} {
		if len(args) < 1 {
			return nil
		}
		applyState(args[0].String())
		return nil
	})
	ui.Set("setState", _uiSetStateFn)

	_uiSetProgressFn = js.FuncOf(func(this js.Value, args []js.Value) interface{} {
		if len(args) < 1 {
			return nil
		}
		pct := int(args[0].Float() * 100)
		sponsorMu.RLock()
		lbl := statusLabelElem
		sponsorMu.RUnlock()
		if !lbl.IsUndefined() {
			lbl.Set("textContent", fmt.Sprintf("%d%%", pct))
		}
		return nil
	})
	ui.Set("setProgress", _uiSetProgressFn)

	_uiSetCircuitFn = js.FuncOf(func(this js.Value, args []js.Value) interface{} {
		if len(args) < 1 {
			return nil
		}
		var info string
		if args[0].Type() == js.TypeString {
			info = args[0].String()
		} else {
			// Format object as readable key: value lines instead of raw JSON.
			obj := args[0]
			keys := js.Global().Get("Object").Call("keys", obj)
			lines := make([]string, keys.Length())
			for i := 0; i < keys.Length(); i++ {
				k := keys.Index(i).String()
				v := obj.Get(k)
				lines[i] = fmt.Sprintf("%s: %s", k, v.String())
			}
			info = strings.Join(lines, "\n")
		}
		sponsorMu.RLock()
		tip := tooltipElem
		sponsorMu.RUnlock()
		if !tip.IsUndefined() {
			tip.Set("textContent", info)
			// Keep osh-hidden — tooltip is revealed via CSS :hover on the status wrapper.
			tip.Set("className", "osh-tooltip osh-hidden")
		}
		return nil
	})
	ui.Set("setCircuit", _uiSetCircuitFn)

	_uiSetGradeFn = js.FuncOf(func(this js.Value, args []js.Value) interface{} {
		if len(args) < 1 {
			return nil
		}
		grade := args[0].Int()
		if grade < 0 {
			grade = 0
		}
		if grade > 3 {
			grade = 3
		}
		gradeLabel := ""
		if len(args) > 1 {
			gradeLabel = args[1].String()
		}
		detail := ""
		if len(args) > 2 && args[2].Type() == js.TypeString {
			detail = args[2].String()
		}
		updateGradeDOM(grade, gradeLabel, detail)
		return nil
	})
	ui.Set("setGrade", _uiSetGradeFn)

	_uiOnRefreshFn = js.FuncOf(func(this js.Value, args []js.Value) interface{} {
		if len(args) < 1 {
			return nil
		}
		sponsorMu.Lock()
		uiRefreshCB = args[0]
		sponsorMu.Unlock()
		// Enable the refresh button now that a callback is wired.
		sponsorMu.RLock()
		btn := refreshBtnElem
		sponsorMu.RUnlock()
		if !btn.IsUndefined() {
			btn.Set("disabled", false)
		}
		return nil
	})
	ui.Set("onRefresh", _uiOnRefreshFn)

	// setButton(text, title, callback) — update the action button's label,
	// tooltip, and click handler.  Pass null callback to disable.
	_uiSetButtonFn = js.FuncOf(func(this js.Value, args []js.Value) interface{} {
		if len(args) < 2 {
			return nil
		}
		text := args[0].String()
		title := args[1].String()

		sponsorMu.RLock()
		btn := refreshBtnElem
		sponsorMu.RUnlock()
		if btn.IsUndefined() {
			return nil
		}
		btn.Set("textContent", text)
		btn.Set("title", title)

		if len(args) >= 3 && args[2].Type() == js.TypeFunction {
			sponsorMu.Lock()
			uiRefreshCB = args[2]
			sponsorMu.Unlock()
			btn.Set("disabled", false)
		} else {
			sponsorMu.Lock()
			uiRefreshCB = js.Undefined()
			sponsorMu.Unlock()
			btn.Set("disabled", true)
		}
		return nil
	})
	ui.Set("setButton", _uiSetButtonFn)

	safeSet("__oshUI", ui)
}

// applyState updates the status dot class and label text.
func applyState(state string) {
	sponsorMu.RLock()
	dot := statusDotElem
	lbl := statusLabelElem
	btn := refreshBtnElem
	cb := uiRefreshCB
	sponsorMu.RUnlock()

	if dot.IsUndefined() {
		return
	}

	dot.Set("className", "osh-dot osh-dot--"+state)

	if !lbl.IsUndefined() {
		switch state {
		case "idle":
			lbl.Set("textContent", "Tor")
		case "connecting":
			lbl.Set("textContent", "connecting…")
		case "bootstrapping":
			lbl.Set("textContent", "bootstrapping…")
		case "connected":
			lbl.Set("textContent", "connected")
		case "error":
			lbl.Set("textContent", "error")
		}
	}

	// Button enablement is now managed by setButton() from JS.
	// Only auto-disable when no callback is registered at all.
	if !btn.IsUndefined() && (cb.IsUndefined() || cb.IsNull()) {
		btn.Set("disabled", true)
	}
}

// updateGradeDOM updates the safety pill color and appends to the log.
func updateGradeDOM(grade int, label, detail string) {
	sponsorMu.RLock()
	lock := safetyLockElem
	logEl := safetyLogElem
	sponsorMu.RUnlock()

	if lock.IsUndefined() {
		return
	}

	// Map grade 0-3 to hue: 120(green) → 80 → 30 → 0(red)
	hues := [4]int{120, 80, 30, 0}
	hue := hues[0]
	if grade >= 0 && grade < 4 {
		hue = hues[grade]
	}
	lock.Get("style").Set("color", fmt.Sprintf("hsl(%d,60%%,50%%)", hue))

	// Append to the log inner element.
	if !logEl.IsUndefined() && detail != "" {
		inner := logEl.Get("firstChild")
		if !inner.IsUndefined() && !inner.IsNull() {
			existing := inner.Get("textContent").String()
			if existing == "No findings." {
				inner.Set("textContent", detail)
			} else {
				inner.Set("textContent", existing+"\n"+detail)
			}
		}
	}
}

// ── Tamper event ──────────────────────────────────────────────────────────────

func dispatchTamperEvent(bounces int) {
	detail := js.Global().Get("Object").New()
	detail.Set("component", "sponsor")
	detail.Set("bounces", bounces)

	evtInit := js.Global().Get("Object").New()
	evtInit.Set("detail", detail)
	evtInit.Set("bubbles", false)
	evtInit.Set("cancelable", false)

	sponsorMu.RLock()
	doc := sponsorDoc
	sponsorMu.RUnlock()

	evt := js.Global().Get("CustomEvent").New("osh-tamper-detected", evtInit)
	doc.Call("dispatchEvent", evt)
}

// ── Sponsor removal handler ───────────────────────────────────────────────────

// goOnSponsorRemoved launches onSponsorRemoved in a goroutine with a recover
// wrapper so a panic there does not crash the WASM kernel.
func goOnSponsorRemoved() {
	go func() {
		defer func() {
			if r := recover(); r != nil {
				log.Printf("[sponsor] onSponsorRemoved panic (recovered): %v", r)
			}
		}()
		onSponsorRemoved()
	}()
}

func onSponsorRemoved() {
	if !reinjecting.CompareAndSwap(0, 1) {
		return
	}
	defer reinjecting.Store(0)

	sponsorMu.RLock()
	host := sponsorHostElem
	sponsorMu.RUnlock()
	if !host.IsUndefined() && host.Get("isConnected").Bool() {
		return
	}

	sponsorLive.Store(false)

	now := time.Now().UnixNano()
	total := bounceTotal.Load()
	bounceTimes[total%3].Store(now)
	bounceTotal.Add(1)
	total++ // reflect the post-increment value

	threshold := int64(3)
	if suspiciousPreMO.Load() {
		threshold = 2
	}

	if total >= threshold {
		oldest := bounceTimes[(total-threshold)%3].Load()
		if time.Duration(now-oldest) < 5*time.Second {
			dispatchTamperEvent(int(total))
		}
	}

	injectSponsor()
}

// ── Periodic monitor ──────────────────────────────────────────────────────────

// monitorSponsor periodically verifies that the shadow host and sponsor element
// are still present and visible.  Uses random 2–5 s intervals to defeat
// timing-based evasion where an attacker removes and re-inserts the element
// between fixed-interval checks.
func monitorSponsor() {
	for {
		delay := time.Duration(2000+rand.Intn(3000)) * time.Millisecond
		time.Sleep(delay)

		sponsorMu.RLock()
		host := sponsorHostElem
		elem := sponsorElem
		sponsorMu.RUnlock()

		if host.IsUndefined() || elem.IsUndefined() {
			continue
		}

		if !host.Get("isConnected").Bool() {
			sponsorLive.Store(false)
			if reinjecting.Load() == 0 { // G4
				goOnSponsorRemoved()
			}
			continue
		}

		// Sponsor link must still be connected inside the shadow root.
		if !elem.Get("isConnected").Bool() {
			sponsorLive.Store(false)
			if reinjecting.Load() == 0 { // G4
				goOnSponsorRemoved()
			}
			continue
		}

		// Check host computed style — catches CSS hiding the host element.
		// getComputedStyle can return null in some edge cases (e.g. detached
		// documents); guard before calling methods on it.
		hostCs := js.Global().Call("getComputedStyle", host)
		if !hostCs.IsNull() && !hostCs.IsUndefined() {
			if hostCs.Call("getPropertyValue", "display").String() == "none" ||
				hostCs.Call("getPropertyValue", "visibility").String() == "hidden" {
				sponsorLive.Store(false)
				if reinjecting.Load() == 0 { // G4
					goOnSponsorRemoved()
				}
				continue
			}
		}

		// Check sponsor link computed style inside shadow root.
		cs := js.Global().Call("getComputedStyle", elem)
		if cs.IsNull() || cs.IsUndefined() {
			continue // can't verify — skip this tick
		}
		display := cs.Call("getPropertyValue", "display").String()
		vis := cs.Call("getPropertyValue", "visibility").String()
		opacity := cs.Call("getPropertyValue", "opacity").String()
		if display == "none" || vis == "hidden" || opacity == "0" {
			sponsorLive.Store(false)
			if reinjecting.Load() == 0 { // G4
				goOnSponsorRemoved()
			}
			continue
		}

		sponsorLive.Store(true)
	}
}

// ── MO registry audit ─────────────────────────────────────────────────────────

func auditMoRegistry() {
	caps := js.Global().Get("__oshCaps")
	if caps.IsUndefined() || caps.IsNull() {
		return
	}
	registry := caps.Get("_reg")
	if registry.IsUndefined() || registry.IsNull() {
		return
	}
	n := registry.Get("length").Int()
	if n == 0 {
		return
	}

	sponsorMu.RLock()
	body := sponsorBody
	sponsorMu.RUnlock()

	for i := 0; i < n; i++ {
		entry := registry.Index(i)
		observed := entry.Get("observed")
		oLen := observed.Get("length").Int()
		for j := 0; j < oLen; j++ {
			obs := observed.Index(j)
			opts := obs.Get("opts")
			if opts.IsUndefined() || opts.IsNull() {
				continue
			}
			target := obs.Get("target")
			if target.Equal(body) && (opts.Get("childList").Bool() || opts.Get("subtree").Bool()) {
				suspiciousPreMO.Store(true)
				return
			}
		}
	}
}
