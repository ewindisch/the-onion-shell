//go:build js && wasm

package main

import (
	"fmt"
	"sync/atomic"
	"syscall/js"
	"time"
)

// bitcoinAddress is compiled into the binary; the only way to change it without
// a recompile is to patch the WASM binary itself.
const bitcoinAddress = "bc1qzme7tqdksp9rr69xzautq05vy8v85v6pvs9lgh"

const (
	sponsorElemID  = "osh-fund"
	sponsorModalID = "osh-fund-modal"
)

// js.Func values must be kept alive for the page's lifetime to prevent
// "call to released function" panics.  Never reassign these vars.
var (
	_sponsorClickFn  js.Func // sponsor element click → show modal
	_sponsorCloseFn  js.Func // modal close button click → hide modal
	_sponsorBdropFn  js.Func // modal backdrop click → hide modal
	_sponsorBodyMoFn js.Func // body MutationObserver callback
	_sponsorAttrMoFn js.Func // element attribute MutationObserver callback
)

// Shared JS value references created once, never re-created.
var (
	sponsorDoc       js.Value // document
	sponsorBody      js.Value // document.body
	sponsorAttrMo    js.Value // attribute MO instance (observe() is re-called on re-inject)
	sponsorModalElem js.Value // modal backdrop element
)

// Bounce tracking for tamper-detection heuristic.
var (
	sponsorBounceCount int64
	sponsorBounceFirst int64 // UnixNano of first bounce in current window
)

// InitSponsor injects the sponsor footer element and wires tamper detection.
// Call as: go InitSponsor()
func InitSponsor() {
	doc := js.Global().Get("document")
	body := doc.Get("body")
	for body.IsNull() || body.IsUndefined() {
		time.Sleep(50 * time.Millisecond)
		body = doc.Get("body")
	}

	sponsorDoc = doc
	sponsorBody = body

	initSponsorFuncs()
	buildSponsorModal()
	injectSponsor()
	startBodyMo()
	go monitorSponsor()
	logMoRegistry()
}

// initSponsorFuncs creates all js.Func values once.  Must be called before any
// function that registers event listeners or MutationObservers.
func initSponsorFuncs() {
	_sponsorClickFn = js.FuncOf(func(this js.Value, args []js.Value) interface{} {
		showSponsorModal()
		return nil
	})
	_sponsorCloseFn = js.FuncOf(func(this js.Value, args []js.Value) interface{} {
		hideSponsorModal()
		return nil
	})
	// _sponsorBdropFn closes the modal when the user clicks the backdrop itself
	// (not the inner modal card).  sponsorModalElem is set in buildSponsorModal()
	// which runs immediately after initSponsorFuncs(), so the closure sees the
	// correct value at call time.
	_sponsorBdropFn = js.FuncOf(func(this js.Value, args []js.Value) interface{} {
		if len(args) > 0 && args[0].Get("target").Equal(sponsorModalElem) {
			hideSponsorModal()
		}
		return nil
	})
	_sponsorBodyMoFn = js.FuncOf(func(this js.Value, args []js.Value) interface{} {
		el := sponsorDoc.Call("getElementById", sponsorElemID)
		if el.IsNull() || el.IsUndefined() {
			go onSponsorRemoved()
		}
		return nil
	})
	_sponsorAttrMoFn = js.FuncOf(func(this js.Value, args []js.Value) interface{} {
		el := sponsorDoc.Call("getElementById", sponsorElemID)
		if !el.IsNull() && !el.IsUndefined() {
			el.Get("style").Set("cssText", sponsorCSS())
		}
		return nil
	})
}

// sponsorCSS returns the inline cssText for the sponsor element.
// Every property carries !important so external stylesheets cannot hide it.
func sponsorCSS() string {
	return "position:fixed!important;" +
		"bottom:0.6rem!important;" +
		"right:0.8rem!important;" +
		"z-index:2147483647!important;" +
		"font-size:0.75rem!important;" +
		"color:#f0c040!important;" +
		"background:rgba(13,13,26,0.85)!important;" +
		"padding:0.25rem 0.6rem!important;" +
		"border-radius:4px!important;" +
		"pointer-events:auto!important;" +
		"display:block!important;" +
		"visibility:visible!important;" +
		"opacity:1!important;" +
		"max-width:none!important;" +
		"overflow:visible!important;" +
		"clip:auto!important;" +
		"transform:none!important;" +
		"cursor:pointer!important;"
}

// buildSponsorModal creates the modal once and appends it to body hidden.
// Use showSponsorModal / hideSponsorModal to toggle visibility.
func buildSponsorModal() {
	doc := sponsorDoc
	body := sponsorBody

	backdrop := doc.Call("createElement", "div")
	backdrop.Set("id", sponsorModalID)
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

	sponsorModalElem = backdrop
	body.Call("appendChild", backdrop)
}

func showSponsorModal() {
	if sponsorModalElem.IsUndefined() {
		return
	}
	// Re-append defensively in case someone removed it.
	sponsorBody.Call("appendChild", sponsorModalElem)
	sponsorModalElem.Get("style").Set("cssText",
		"position:fixed!important;inset:0!important;"+
			"background:rgba(0,0,0,0.7)!important;"+
			"display:flex!important;align-items:center!important;justify-content:center!important;"+
			"z-index:2147483646!important;padding:1rem!important;")
}

func hideSponsorModal() {
	if sponsorModalElem.IsUndefined() {
		return
	}
	sponsorModalElem.Get("style").Set("cssText",
		"position:fixed!important;inset:0!important;"+
			"background:rgba(0,0,0,0.7)!important;"+
			"display:none!important;align-items:center!important;justify-content:center!important;"+
			"z-index:2147483646!important;padding:1rem!important;")
}

// injectSponsor creates (or re-creates) the sponsor element and appends it to body.
func injectSponsor() {
	doc := sponsorDoc
	body := sponsorBody

	// Remove stale element (including any attacker-supplied element with the same id).
	old := doc.Call("getElementById", sponsorElemID)
	if !old.IsNull() && !old.IsUndefined() {
		pn := old.Get("parentNode")
		if !pn.IsNull() && !pn.IsUndefined() {
			pn.Call("removeChild", old)
		}
	}

	el := doc.Call("createElement", "div")
	el.Set("id", sponsorElemID)
	el.Get("style").Set("cssText", sponsorCSS())
	el.Set("textContent", "💛 sponsor this project")
	el.Call("addEventListener", "click", _sponsorClickFn)

	body.Call("appendChild", el)
	startAttrMo(el)
}

// startBodyMo registers a MutationObserver on <body> to detect sponsor removal.
func startBodyMo() {
	nmo := nativeMutationObserver()
	if nmo.IsUndefined() {
		return
	}
	mo := nmo.New(_sponsorBodyMoFn)
	opts := js.Global().Get("Object").New()
	opts.Set("childList", true)
	opts.Set("subtree", true)
	mo.Call("observe", sponsorBody, opts)
}

// startAttrMo registers (or re-registers) the attribute MO on the given element
// to restore inline styles when the style/class/hidden attributes are changed.
func startAttrMo(el js.Value) {
	nmo := nativeMutationObserver()
	if nmo.IsUndefined() {
		return
	}
	if sponsorAttrMo.IsUndefined() {
		sponsorAttrMo = nmo.New(_sponsorAttrMoFn)
	}
	filter := js.Global().Get("Array").New()
	filter.Call("push", "style")
	filter.Call("push", "class")
	filter.Call("push", "hidden")
	opts := js.Global().Get("Object").New()
	opts.Set("attributes", true)
	opts.Set("attributeFilter", filter)
	sponsorAttrMo.Call("observe", el, opts)
}

// nativeMutationObserver returns window.__NativeMO (set by compat.js) or
// falls back to window.MutationObserver.
func nativeMutationObserver() js.Value {
	nmo := js.Global().Get("__NativeMO")
	if !nmo.IsUndefined() {
		return nmo
	}
	return js.Global().Get("MutationObserver")
}

// onSponsorRemoved is called when the sponsor element disappears.
// It tracks bounces, fires a tamper event when the threshold is exceeded,
// and re-injects the element.
func onSponsorRemoved() {
	// Prevent double-handling if another goroutine already re-injected.
	el := sponsorDoc.Call("getElementById", sponsorElemID)
	if !el.IsNull() && !el.IsUndefined() {
		return
	}

	now := time.Now().UnixNano()
	count := atomic.AddInt64(&sponsorBounceCount, 1)
	if count == 1 {
		atomic.StoreInt64(&sponsorBounceFirst, now)
	}
	first := atomic.LoadInt64(&sponsorBounceFirst)
	if count >= 3 && time.Duration(now-first) < 5*time.Second {
		dispatchTamperEvent(int(count))
	}

	injectSponsor()
}

// dispatchTamperEvent fires "osh-tamper-detected" on document so that boot.js
// can warn the user in the terminal.
func dispatchTamperEvent(bounces int) {
	detail := js.Global().Get("Object").New()
	detail.Set("component", "sponsor")
	detail.Set("bounces", bounces)

	evtInit := js.Global().Get("Object").New()
	evtInit.Set("detail", detail)
	evtInit.Set("bubbles", false)
	evtInit.Set("cancelable", false)

	evt := js.Global().Get("CustomEvent").New("osh-tamper-detected", evtInit)
	sponsorDoc.Call("dispatchEvent", evt)
}

// monitorSponsor periodically re-applies inline styles and checks computed
// visibility to catch CSS-class-based hiding attacks.
func monitorSponsor() {
	for {
		time.Sleep(3 * time.Second)

		el := sponsorDoc.Call("getElementById", sponsorElemID)
		if el.IsNull() || el.IsUndefined() {
			continue // body MO will handle re-injection
		}

		// Re-apply inline style defensively (defeats style attribute clearing).
		el.Get("style").Set("cssText", sponsorCSS())

		// Check computed style for CSS-class-based hiding.
		cs := js.Global().Call("getComputedStyle", el)
		display := cs.Call("getPropertyValue", "display").String()
		vis := cs.Call("getPropertyValue", "visibility").String()
		opacity := cs.Call("getPropertyValue", "opacity").String()
		if display == "none" || vis == "hidden" || opacity == "0" {
			go onSponsorRemoved()
		}
	}
}

// logMoRegistry logs any MutationObserver registrations that compat.js captured
// before WASM started.
func logMoRegistry() {
	registry := js.Global().Get("__moRegistry")
	if registry.IsUndefined() || registry.IsNull() {
		return
	}
	n := registry.Get("length").Int()
	if n > 0 {
		js.Global().Get("console").Call("log",
			fmt.Sprintf("[sponsor] %d pre-existing MutationObserver(s) detected before WASM", n))
	}
}
