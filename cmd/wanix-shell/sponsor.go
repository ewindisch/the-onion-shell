//go:build js && wasm

package main

import (
	"fmt"
	"log"
	"math/rand"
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
	_sponsorCheckFn  js.Func // window.__oshSponsorOk — must be stored here to prevent GC
	_statusChipClickFn js.Func // status chip click → dispatch osh-status-click
	_statusChipKeyFn   js.Func // status chip Enter/Space → dispatch osh-status-click
	_lockClickFn       js.Func // end session button click → reload
	_langChangeFn      js.Func // lang select change → setLocale
	_langLocaleChangedFn js.Func // i18n-locale-changed → sync select

	// __oshUI exported function handles
	_uiSetStateFn       js.Func
	_uiSetProgressFn    js.Func
	_uiSetGradeFn       js.Func
	_uiSetLockVisibleFn js.Func
)

// ── JS value references ───────────────────────────────────────────────────────
// All reads and writes must hold sponsorMu at the appropriate level.
var sponsorMu sync.RWMutex

var (
	sponsorDoc        js.Value // document
	sponsorBody       js.Value // document.body
	headerElem        js.Value // #header container (light DOM — monitored)
	sponsorModalElem  js.Value // modal backdrop element (in <body>)
	sponsorHostElem   js.Value // shadow host <div> inside #header
	sponsorShadowRoot js.Value // closed ShadowRoot
	sponsorElem       js.Value // sponsor <a> inside shadow root

	// Header shadow DOM UI elements (all inside shadow root)
	headerH1Elem    js.Value // <h1> title
	langSelectElem  js.Value // language <select>
	lockBtnElem     js.Value // end session <button>
	statusDotElem   js.Value // status dot <span>
	statusLabelElem js.Value // status label <span>
	safetyPillElem  js.Value // security pill <button>
	safetyLockElem  js.Value // lock icon <span> inside pill
	safetyLogElem   js.Value // log popover <div>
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
	// Deferred lang select population — wait for i18n to be ready.
	go func() {
		defer func() {
			if r := recover(); r != nil {
				log.Printf("[sponsor] lang select population panic (recovered): %v", r)
			}
		}()
		i18nReady := js.Global().Get("i18nReady")
		if !i18nReady.IsUndefined() && !i18nReady.IsNull() {
			// Block this goroutine until the i18nReady Promise resolves.
			ch := make(chan struct{}, 1)
			onDone := js.FuncOf(func(this js.Value, args []js.Value) interface{} {
				ch <- struct{}{}
				return nil
			})
			i18nReady.Call("then", onDone)
			<-ch
			onDone.Release()
		}
		populateLangSelect()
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
	// Body MO: checks whether #header is still in the document.
	_sponsorBodyMoFn = js.FuncOf(func(this js.Value, args []js.Value) interface{} {
		sponsorMu.RLock()
		hdr := headerElem
		sponsorMu.RUnlock()
		if !hdr.IsUndefined() && !hdr.Get("isConnected").Bool() {
			sponsorLive.Store(false)
			goOnSponsorRemoved()
		}
		return nil
	})
	// End Session button click → reload.
	_lockClickFn = js.FuncOf(func(this js.Value, args []js.Value) interface{} {
		js.Global().Get("location").Call("reload")
		return nil
	})
	// Language select change → setLocale.
	_langChangeFn = js.FuncOf(func(this js.Value, args []js.Value) interface{} {
		sponsorMu.RLock()
		sel := langSelectElem
		sponsorMu.RUnlock()
		if !sel.IsUndefined() {
			code := sel.Get("value").String()
			i18n := js.Global().Get("i18n")
			if !i18n.IsUndefined() && !i18n.IsNull() {
				i18n.Call("setLocale", code)
			}
		}
		return nil
	})
	// i18n-locale-changed → sync the lang select value.
	_langLocaleChangedFn = js.FuncOf(func(this js.Value, args []js.Value) interface{} {
		if len(args) > 0 {
			detail := args[0].Get("detail")
			if !detail.IsUndefined() {
				locale := detail.Get("locale").String()
				sponsorMu.RLock()
				sel := langSelectElem
				sponsorMu.RUnlock()
				if !sel.IsUndefined() {
					sel.Set("value", locale)
				}
				// Update RTL direction on host
				updateHeaderDir()
			}
		}
		return nil
	})
	js.Global().Call("addEventListener", "i18n-locale-changed", _langLocaleChangedFn)
	// Status chip click: dispatch osh-status-click event for boot.js to toggle the dialing modal.
	dispatchStatusClick := func() {
		sponsorMu.RLock()
		doc := sponsorDoc
		sponsorMu.RUnlock()
		if doc.IsUndefined() {
			return
		}
		evtInit := js.Global().Get("Object").New()
		evtInit.Set("bubbles", false)
		evtInit.Set("cancelable", false)
		evt := js.Global().Get("CustomEvent").New("osh-status-click", evtInit)
		doc.Call("dispatchEvent", evt)
	}
	_statusChipClickFn = js.FuncOf(func(this js.Value, args []js.Value) interface{} {
		dispatchStatusClick()
		return nil
	})
	_statusChipKeyFn = js.FuncOf(func(this js.Value, args []js.Value) interface{} {
		if len(args) > 0 {
			key := args[0].Get("key").String()
			if key == "Enter" || key == " " {
				args[0].Call("preventDefault")
				dispatchStatusClick()
			}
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

// injectSponsor creates (or re-creates) the shadow host inside #header and
// builds the full header chrome: h1 title, language selector, end session
// button, status chip, sponsor link, and security logs pill with popover.
// Uses the native attachShadow captured by compat.js (H4 fix).
func injectSponsor() {
	sponsorMu.RLock()
	doc := sponsorDoc
	oldHost := sponsorHostElem
	sponsorMu.RUnlock()

	// Find #header — wait up to 2 s for DOMContentLoaded.
	hdr := doc.Call("getElementById", "header")
	if hdr.IsNull() || hdr.IsUndefined() {
		deadline := time.Now().Add(2 * time.Second)
		for (hdr.IsNull() || hdr.IsUndefined()) && time.Now().Before(deadline) {
			time.Sleep(50 * time.Millisecond)
			hdr = doc.Call("getElementById", "header")
		}
	}
	if hdr.IsNull() || hdr.IsUndefined() {
		sponsorMu.RLock()
		hdr = sponsorBody
		sponsorMu.RUnlock()
	}

	// G1: Clear stored refs BEFORE removing the old host from the DOM.
	sponsorMu.Lock()
	headerElem = hdr
	sponsorHostElem = js.Undefined()
	sponsorShadowRoot = js.Undefined()
	sponsorElem = js.Undefined()
	headerH1Elem = js.Undefined()
	langSelectElem = js.Undefined()
	lockBtnElem = js.Undefined()
	statusDotElem = js.Undefined()
	statusLabelElem = js.Undefined()
	safetyPillElem = js.Undefined()
	safetyLockElem = js.Undefined()
	safetyLogElem = js.Undefined()
	sponsorMu.Unlock()

	// Remove stale host by reference.
	if !oldHost.IsUndefined() {
		pn := oldHost.Get("parentNode")
		if !pn.IsNull() && !pn.IsUndefined() {
			pn.Call("removeChild", oldHost)
		}
	}

	// Clear light DOM fallback content (h1, header-controls) — shadow DOM takes over.
	for hdr.Get("firstChild").Truthy() {
		hdr.Call("removeChild", hdr.Get("firstChild"))
	}

	// Shadow host: fills the entire #header via the :host rule.
	host := doc.Call("createElement", "div")
	hdr.Call("appendChild", host)

	shadowOpts := js.Global().Get("Object").New()
	shadowOpts.Set("mode", "closed")
	shadow := nativeAttachShadow(host, shadowOpts)
	if shadow.IsNull() || shadow.IsUndefined() {
		shadow = host
	}

	// ── Shadow-scoped CSS ─────────────────────────────────────────────────────
	styleEl := doc.Call("createElement", "style")
	styleEl.Set("textContent", headerShadowCSS())
	shadow.Call("appendChild", styleEl)

	// ── H1 title (left side) ─────────────────────────────────────────────────
	h1 := doc.Call("createElement", "h1")
	h1.Set("className", "osh-title")
	h1.Set("textContent", "\U0001F9C5 The Onion Shell")
	shadow.Call("appendChild", h1)

	// ── Spacer pushes controls to the right ──────────────────────────────────
	spacer := doc.Call("createElement", "div")
	spacer.Set("className", "osh-spacer")
	shadow.Call("appendChild", spacer)

	// ── Controls group (right side) ──────────────────────────────────────────

	// Sponsor link
	sponsorLink := doc.Call("createElement", "a")
	sponsorLink.Set("className", "osh-sponsor")
	if hideSponsorLink == "1" {
		sponsorLink.Get("style").Set("cssText",
			"position:absolute!important;width:1px!important;height:1px!important;"+
				"overflow:hidden!important;clip:rect(0,0,0,0)!important;"+
				"white-space:nowrap!important;border:0!important;padding:0!important;margin:0!important;")
		sponsorLink.Set("textContent", "sponsor")
		sponsorLink.Set("tabIndex", -1)
		sponsorLink.Set("aria-hidden", "true")
	} else {
		sponsorLink.Set("textContent", "\U0001F49B sponsor")
		sponsorLink.Set("title", "Support this project \u2014 click for Bitcoin address")
		sponsorLink.Call("addEventListener", "click", _sponsorClickFn)
	}
	sponsorLink.Set("href", "#")
	shadow.Call("appendChild", sponsorLink)

	// Status chip (dot + label + chevron)
	wrapper := doc.Call("createElement", "div")
	wrapper.Set("className", "osh-status")
	wrapper.Set("role", "button")
	wrapper.Set("tabIndex", 0)
	wrapper.Call("setAttribute", "aria-expanded", "false")
	wrapper.Call("addEventListener", "click", _statusChipClickFn)
	wrapper.Call("addEventListener", "keydown", _statusChipKeyFn)

	dot := doc.Call("createElement", "span")
	dot.Set("className", "osh-dot osh-dot--idle")
	wrapper.Call("appendChild", dot)

	label := doc.Call("createElement", "span")
	label.Set("className", "osh-label")
	label.Set("textContent", "Tor")
	wrapper.Call("appendChild", label)

	chevron := doc.Call("createElement", "span")
	chevron.Set("className", "osh-chevron")
	chevron.Set("textContent", "\u25BE")
	wrapper.Call("appendChild", chevron)
	shadow.Call("appendChild", wrapper)

	// Logs pill + popover
	pill := doc.Call("createElement", "button")
	pill.Set("className", "osh-safety")
	pill.Set("title", "Security log")

	logIcon := doc.Call("createElement", "span")
	logIcon.Set("className", "osh-safety-lock")
	logIcon.Set("textContent", "\U0001F4DC")
	logIcon.Get("style").Set("color", "hsl(120,60%,50%)")
	pill.Call("appendChild", logIcon)

	pillLabel := doc.Call("createElement", "span")
	pillLabel.Set("textContent", "Logs")
	pill.Call("appendChild", pillLabel)
	shadow.Call("appendChild", pill)

	safetyLog := doc.Call("createElement", "div")
	safetyLog.Set("className", "osh-safety-log osh-hidden")
	safetyLogInner := doc.Call("createElement", "div")
	safetyLogInner.Set("className", "osh-safety-log-inner")
	safetyLogInner.Set("textContent", "No findings.")
	safetyLog.Call("appendChild", safetyLogInner)
	shadow.Call("appendChild", safetyLog)

	pill.Call("addEventListener", "click", js.FuncOf(func(this js.Value, args []js.Value) interface{} {
		sponsorMu.Lock()
		safetyLogOpen = !safetyLogOpen
		open := safetyLogOpen
		logElem := safetyLogElem
		sponsorMu.Unlock()
		if !logElem.IsUndefined() {
			if open {
				logElem.Set("className", "osh-safety-log")
			} else {
				logElem.Set("className", "osh-safety-log osh-hidden")
			}
		}
		return nil
	}))

	// Language selector with globe icon
	langWrap := doc.Call("createElement", "div")
	langWrap.Set("className", "osh-lang-wrap")
	langGlobe := doc.Call("createElement", "span")
	langGlobe.Set("className", "osh-lang-icon")
	langGlobe.Set("textContent", "\U0001F310")
	langWrap.Call("appendChild", langGlobe)
	langSelect := doc.Call("createElement", "select")
	langSelect.Set("className", "osh-lang")
	langSelect.Call("setAttribute", "aria-label", "Language")
	langSelect.Call("addEventListener", "change", _langChangeFn)
	langWrap.Call("appendChild", langSelect)
	shadow.Call("appendChild", langWrap)

	// End Session button (hidden until vault modal calls setLockVisible)
	lockBtn := doc.Call("createElement", "button")
	lockBtn.Set("className", "osh-lock osh-hidden")
	lockBtn.Set("title", "End session")
	lockIcon2 := doc.Call("createElement", "span")
	lockIcon2.Set("textContent", "\U0001F6AA")
	lockLabel := doc.Call("createElement", "span")
	lockLabel.Set("textContent", "End Session")
	lockBtn.Call("appendChild", lockIcon2)
	lockBtn.Call("appendChild", lockLabel)
	lockBtn.Call("addEventListener", "click", _lockClickFn)
	shadow.Call("appendChild", lockBtn)

	// G2: Store all refs under lock BEFORE sponsorLive.Store(true).
	sponsorMu.Lock()
	sponsorHostElem = host
	sponsorShadowRoot = shadow
	sponsorElem = sponsorLink
	headerH1Elem = h1
	langSelectElem = langSelect
	lockBtnElem = lockBtn
	statusDotElem = dot
	statusLabelElem = label
	safetyPillElem = pill
	safetyLockElem = logIcon
	safetyLogElem = safetyLog
	sponsorMu.Unlock()

	// If i18n is already loaded (re-injection case), populate lang select now.
	i18n := js.Global().Get("i18n")
	if !i18n.IsUndefined() && !i18n.IsNull() {
		locales := i18n.Get("LOCALES")
		if !locales.IsUndefined() {
			populateLangSelect()
		}
	}

	sponsorLive.Store(true)
}

// populateLangSelect fills the language <select> with options from window.i18n.LOCALES.
// Safe to call multiple times (clears existing options first).
func populateLangSelect() {
	sponsorMu.RLock()
	sel := langSelectElem
	sponsorMu.RUnlock()
	if sel.IsUndefined() {
		return
	}

	i18n := js.Global().Get("i18n")
	if i18n.IsUndefined() || i18n.IsNull() {
		return
	}
	locales := i18n.Get("LOCALES")
	if locales.IsUndefined() {
		return
	}
	current := i18n.Get("currentLocale").String()

	// Clear existing options.
	for sel.Get("options").Get("length").Int() > 0 {
		sel.Call("remove", 0)
	}

	doc := js.Global().Get("document")
	keys := js.Global().Get("Object").Call("keys", locales)
	n := keys.Get("length").Int()
	for i := 0; i < n; i++ {
		code := keys.Index(i).String()
		meta := locales.Get(code)
		opt := doc.Call("createElement", "option")
		opt.Set("value", code)
		opt.Set("textContent", meta.Get("nativeName").String())
		if code == current {
			opt.Set("selected", true)
		}
		sel.Call("appendChild", opt)
	}

	updateHeaderDir()
}

// updateHeaderDir sets the RTL class on the shadow host based on document direction.
func updateHeaderDir() {
	sponsorMu.RLock()
	host := sponsorHostElem
	sponsorMu.RUnlock()
	if host.IsUndefined() {
		return
	}
	dir := js.Global().Get("document").Get("documentElement").Get("dir").String()
	if dir == "rtl" {
		host.Set("className", "osh-rtl")
	} else {
		host.Set("className", "")
	}
}

// headerShadowCSS returns the shadow-scoped stylesheet injected into the
// closed shadow root.  External stylesheets cannot pierce the shadow boundary.
// All header element styles live here — nothing in style.css for shadow content.
func headerShadowCSS() string {
	return `:host {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    width: 100%;
}
:host(.osh-rtl) { flex-direction: row-reverse; }
.osh-title {
    font-size: 1.5rem;
    font-weight: 600;
    color: #9d4edd;
    margin: 0;
    white-space: nowrap;
}
.osh-spacer { flex: 1; }
.osh-hidden { display: none !important; }

/* Status chip */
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
.osh-status:hover { border-color: #555; cursor: pointer; }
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
.osh-chevron {
    font-size: 0.6rem;
    color: #666;
    transition: color 0.15s;
}
.osh-status:hover .osh-chevron { color: #aaa; }

/* Sponsor */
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

/* Logs pill + popover */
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
}

/* Language selector */
.osh-lang-wrap {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
}
.osh-lang-icon {
    font-size: 0.85rem;
    line-height: 1;
    user-select: none;
}
.osh-lang {
    background: #1a1a2e;
    border: 1px solid #333;
    border-radius: 6px;
    color: #c8d3f5;
    font-size: 0.8rem;
    padding: 0.2rem 0.4rem;
    cursor: pointer;
    outline: none;
    font-family: inherit;
    transition: border-color 0.15s;
}
.osh-lang:hover, .osh-lang:focus { border-color: #555; }
.osh-lang option { background: #1a1a2e; color: #c8d3f5; }

/* End Session button */
.osh-lock {
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
    background: none;
    border: 1px solid #2a2a50;
    border-radius: 6px;
    color: #7090c0;
    cursor: pointer;
    font-size: 0.75rem;
    padding: 0.2rem 0.5rem;
    transition: border-color 0.15s, color 0.15s;
    font-family: inherit;
    line-height: 1;
    white-space: nowrap;
}
.osh-lock:hover {
    border-color: #e74c3c;
    color: #e74c3c;
}

/* Responsive */
@media (max-width: 600px) {
    .osh-title { font-size: 1.25rem; }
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

// startAttrMo is no longer needed — monitoring is done at the #header
// container level, not per-element. Kept as a no-op for reference.
// func startAttrMo(el js.Value) {}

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

	_uiSetLockVisibleFn = js.FuncOf(func(this js.Value, args []js.Value) interface{} {
		if len(args) < 1 {
			return nil
		}
		visible := args[0].Bool()
		sponsorMu.RLock()
		btn := lockBtnElem
		sponsorMu.RUnlock()
		if !btn.IsUndefined() {
			if visible {
				btn.Set("className", "osh-lock")
			} else {
				btn.Set("className", "osh-lock osh-hidden")
			}
		}
		return nil
	})
	ui.Set("setLockVisible", _uiSetLockVisibleFn)

	safeSet("__oshUI", ui)
}

// applyState updates the status dot class and label text.
func applyState(state string) {
	sponsorMu.RLock()
	dot := statusDotElem
	lbl := statusLabelElem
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

// monitorSponsor periodically verifies that the #header container element is
// still present and visible.  Since Go owns everything inside a single shadow
// DOM, if #header is live and visible, all shadow contents are guaranteed
// visible.  Uses random 2–5 s intervals to defeat timing-based evasion.
func monitorSponsor() {
	for {
		delay := time.Duration(2000+rand.Intn(3000)) * time.Millisecond
		time.Sleep(delay)

		sponsorMu.RLock()
		hdr := headerElem
		sponsorMu.RUnlock()

		if hdr.IsUndefined() {
			continue
		}

		// Check #header is still in the document.
		if !hdr.Get("isConnected").Bool() {
			sponsorLive.Store(false)
			if reinjecting.Load() == 0 {
				goOnSponsorRemoved()
			}
			continue
		}

		// Check #header computed style — catches CSS hiding.
		cs := js.Global().Call("getComputedStyle", hdr)
		if cs.IsNull() || cs.IsUndefined() {
			continue
		}
		display := cs.Call("getPropertyValue", "display").String()
		vis := cs.Call("getPropertyValue", "visibility").String()
		opacity := cs.Call("getPropertyValue", "opacity").String()
		if display == "none" || vis == "hidden" || opacity == "0" {
			sponsorLive.Store(false)
			if reinjecting.Load() == 0 {
				goOnSponsorRemoved()
			}
			continue
		}

		// Check #header has non-zero dimensions (catches zero-sizing attacks).
		rect := hdr.Call("getBoundingClientRect")
		if rect.Get("height").Float() < 1 {
			sponsorLive.Store(false)
			if reinjecting.Load() == 0 {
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
