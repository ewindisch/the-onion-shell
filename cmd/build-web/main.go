// build-web computes SHA-256 hashes for all web assets and:
//
//  1. Writes web/js/hashes.js        (Go WASM boot-time WASM verification)
//  2. Renders web/service-worker.js  from web/service-worker.js.tmpl
//  3. Renders web/index.html         from web/index.html.tmpl
//
// Templates are the committed source of truth.  The rendered output files
// are build artifacts — add them to .gitignore.
//
// Run after compiling and compressing WASM artifacts:
//
//	go run ./cmd/build-web [web-dir]
//
// web-dir defaults to "web" relative to the current directory.
package main

import (
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
)

// precacheAssets are small assets fetched eagerly by the SW install handler.
// These are loaded into PRECACHE_URLS so they're available offline immediately.
// Paths are relative to the web directory.
var precacheAssets = []string{
	"index.html",
	"manifest.json",
	"icons/icon.svg",
	"icons/icon-maskable.svg",
	"css/style.css",
	"css/xterm.min.css",
	"wasm_exec.js",
	"js/compat.js",
	"js/i18n.js",
	"js/arti-init.js",
	"js/dir-cache-init.js",
	"js/sw-register.js",
	"js/lang-selector.js",
	"js/hashes.js",
	"js/boot.js",
	"js/disclaimer.js",
	"js/connection-config.js",
	"js/security-monitor.js",
	"js/ladybird-tab.js",
	"locales/en.json",
	"locales/zh.json",
	"locales/fa.json",
	"locales/ckb.json",
	"locales/kmr.json",
	"locales/ru.json",
	"locales/hi.json",
	"locales/es.json",
	"locales/fr.json",
	"locales/bn.json",
	"locales/pt.json",
	"locales/id.json",
	"locales/ja.json",
	"locales/sw.json",
	"locales/am.json",
	"locales/so.json",
	"locales/he.json",
	"js/tor-bridge.js",
	"js/tor-dir-cache.js",
	"js/dialing.js",
	"js/ssh-keystore.js",
	"js/vault.js",
	"js/wasm-loader.js",
	"js/wanix-handle.bundle.js",
	"js/xterm.min.js",
	"js/xterm-addon-fit.min.js",
	"js/xterm-addon-webgl.min.js",
	"arti-pkg/arti_bridge.js",
}

// deferredAssets are large WASM/binary assets NOT fetched during SW install.
// The app fetches them naturally (wasm-loader.js, arti-init.js, ladybird-tab.js);
// the SW runtime fetch handler caches them on intercept after clients.claim().
// This avoids double-fetching tens of MB on first visit.
// They still appear in INTEGRITY_MAP for verification and in allAssets for hashing.
var deferredAssets = []string{
	"arti-pkg/arti_bridge_bg.wasm.gz",
	"osh.wasm.gz",
	"ladybird/index.js",
	"ladybird/index.wasm",
	"ladybird/index.data",
}

// allAssets is precacheAssets + deferredAssets — used for hashing and integrity map.
var allAssets = append(append([]string{}, precacheAssets...), deferredAssets...)

// wasmAssets are exposed in hashes.js for Go WASM boot-time verification.
var wasmAssets = []string{
	"osh.wasm.gz",
	"arti-pkg/arti_bridge_bg.wasm.gz",
	"ladybird/index.js",
}

// swBlockMarker is the placeholder in service-worker.js.tmpl that the build
// tool replaces with the generated PRECACHE_URLS + INTEGRITY_MAP block.
const swBlockMarker = "// {{GENERATED_BLOCK}}"

func main() {
	webDir := "web"
	if len(os.Args) > 1 {
		webDir = os.Args[1]
	}
	// Templates live in web-templates/, not in the distributed web/ directory.
	tmplDir := filepath.Join(filepath.Dir(webDir), "web-templates")

	fmt.Printf(">>> build-web: hashing %d assets in %s/\n", len(allAssets), webDir)

	// Phase 1: hash all assets except hashes.js (not written yet).
	// Precache assets must exist; deferred assets are skipped if absent.
	deferredSet := make(map[string]bool, len(deferredAssets))
	for _, p := range deferredAssets {
		deferredSet[p] = true
	}
	hashes := make(map[string]string, len(allAssets))
	for _, path := range allAssets {
		if path == "js/hashes.js" {
			continue
		}
		h, err := sha256B64(filepath.Join(webDir, path))
		if err != nil {
			if os.IsNotExist(err) {
				if deferredSet[path] {
					fmt.Printf("    skip (not found): %s\n", path)
					continue
				}
				fatalf("precache asset not found: %s (remove from precacheAssets or add the file)", path)
			}
			fatalf("hash %s: %v", path, err)
		}
		hashes[path] = "sha256-" + h
		fmt.Printf("    %s: %s...%s\n", path, h[:4], h[len(h)-4:])
	}

	// Phase 2: write hashes.js.
	if err := writeHashesJS(webDir, hashes); err != nil {
		fatalf("write hashes.js: %v", err)
	}
	fmt.Println("    wrote: js/hashes.js")

	// Phase 3: hash hashes.js itself and add to map.
	h, err := sha256B64(filepath.Join(webDir, "js", "hashes.js"))
	if err != nil {
		fatalf("hash js/hashes.js: %v", err)
	}
	hashes["js/hashes.js"] = "sha256-" + h
	fmt.Printf("    js/hashes.js: %s...%s\n", h[:4], h[len(h)-4:])

	// Phase 4: render service-worker.js from template.
	if err := renderServiceWorker(tmplDir, webDir, hashes); err != nil {
		fatalf("render service-worker.js: %v", err)
	}
	fmt.Println("    rendered: service-worker.js")

	// Phase 5: render index.html from template.
	if err := renderIndexHTML(tmplDir, webDir, hashes); err != nil {
		fatalf("render index.html: %v", err)
	}
	fmt.Println("    rendered: index.html")

	fmt.Println(">>> build-web: done")
}

// sha256B64 returns the standard base64 SHA-256 digest of the file at path.
func sha256B64(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return base64.StdEncoding.EncodeToString(h.Sum(nil)), nil
}

// writeHashesJS writes web/js/hashes.js containing WASM asset hashes for
// Go WASM boot-time verification.
func writeHashesJS(webDir string, hashes map[string]string) error {
	var sb strings.Builder
	sb.WriteString("// Generated by build-web — do not edit manually.\n")
	sb.WriteString("// SHA-256 (base64) hashes of critical WASM assets for Go boot-time verification.\n")
	sb.WriteString("// Format: 'sha256-' + base64(SHA-256(file_bytes))\n")
	sb.WriteString("window.__oshHashes = {\n")
	for _, p := range wasmAssets {
		if h, ok := hashes[p]; ok {
			sb.WriteString(fmt.Sprintf("  %q: %q,\n", p, h))
		}
	}
	sb.WriteString("};\n")
	return os.WriteFile(filepath.Join(webDir, "js", "hashes.js"), []byte(sb.String()), 0644)
}

// renderServiceWorker reads service-worker.js.tmpl from tmplDir, replaces the
// {{GENERATED_BLOCK}} marker with PRECACHE_URLS + INTEGRITY_MAP, and writes
// service-worker.js to webDir.
func renderServiceWorker(tmplDir, webDir string, hashes map[string]string) error {
	tmplPath := filepath.Join(tmplDir, "service-worker.js.tmpl")
	src, err := os.ReadFile(tmplPath)
	if err != nil {
		return err
	}
	content := string(src)
	if !strings.Contains(content, swBlockMarker) {
		return fmt.Errorf("service-worker.js.tmpl: missing %q marker", swBlockMarker)
	}
	content = strings.ReplaceAll(content, swBlockMarker, buildSWBlock(hashes))
	return os.WriteFile(filepath.Join(webDir, "service-worker.js"), []byte(content), 0644)
}

// buildSWBlock returns the generated PRECACHE_URLS + INTEGRITY_MAP JS constants.
func buildSWBlock(hashes map[string]string) string {
	var sb strings.Builder
	sb.WriteString("/** Small assets precached eagerly on SW install. Large WASM/binary\n")
	sb.WriteString(" *  assets are excluded — the app fetches them naturally and the SW\n")
	sb.WriteString(" *  runtime fetch handler caches them on intercept (avoids double-fetch). */\n")
	sb.WriteString("const PRECACHE_URLS = [\n")
	sb.WriteString("  SW_BASE,\n")
	for _, p := range precacheAssets {
		sb.WriteString(fmt.Sprintf("  SW_BASE + %q,\n", p))
	}
	sb.WriteString("];\n")
	sb.WriteString("\n")
	sb.WriteString("/**\n")
	sb.WriteString(" * SHA-256 integrity hashes for all assets (precached + deferred), baked in by build-web.\n")
	sb.WriteString(" * The SW verifies network-fetched responses before caching them (T3 defence).\n")
	sb.WriteString(" * Keys are root-relative paths (e.g. \"js/boot.js\", \"index.html\").\n")
	sb.WriteString(" */\n")
	sb.WriteString("const INTEGRITY_MAP = {\n")
	for _, k := range sortedKeys(hashes) {
		sb.WriteString(fmt.Sprintf("  %q: %q,\n", k, hashes[k]))
	}
	sb.WriteString("};\n")
	return sb.String()
}

// renderIndexHTML reads index.html.tmpl from tmplDir, injects integrity=
// attributes on all <script src> and <link href> tags, and writes index.html
// to webDir.
func renderIndexHTML(tmplDir, webDir string, hashes map[string]string) error {
	tmplPath := filepath.Join(tmplDir, "index.html.tmpl")
	src, err := os.ReadFile(tmplPath)
	if err != nil {
		return err
	}
	content := string(src)

	// Inject integrity= after the src= or href= closing quote.
	// Regex captures: (tag-open-and-attr-prefix)(path)(closing-quote)
	// The > that closes the tag is NOT part of the match and stays in place.
	scriptRe := regexp.MustCompile(`(<script\b[^>]*\ssrc=")([^"]+)(")`)
	content = injectIntegrity(content, scriptRe, "script", hashes)

	linkRe := regexp.MustCompile(`(<link\b[^>]*\shref=")([^"]+)(")`)
	content = injectIntegrity(content, linkRe, "link", hashes)

	return os.WriteFile(filepath.Join(webDir, "index.html"), []byte(content), 0644)
}

// injectIntegrity appends integrity= after the src/href attribute in matched tags.
// groups: [full-match, tag-prefix-including-quote, path, closing-quote]
func injectIntegrity(content string, re *regexp.Regexp, tagName string, hashes map[string]string) string {
	return re.ReplaceAllStringFunc(content, func(match string) string {
		groups := re.FindStringSubmatch(match)
		if len(groups) < 4 {
			return match
		}
		path := groups[2]
		h, ok := hashes[path]
		if !ok {
			fmt.Fprintf(os.Stderr, "build-web: warn: no hash for %q in <%s> tag (check path format)\n", path, tagName)
			return match // not a precached asset — leave as-is
		}
		return groups[1] + path + groups[3] + ` integrity="` + h + `" crossorigin="anonymous"`
	})
}

func sortedKeys(m map[string]string) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

func fatalf(format string, args ...any) {
	fmt.Fprintf(os.Stderr, "build-web: "+format+"\n", args...)
	os.Exit(1)
}
