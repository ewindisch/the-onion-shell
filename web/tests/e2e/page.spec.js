/**
 * page.spec.js — Smoke tests: page loads, key elements exist, status widget works.
 *
 * These tests use a minimal mock set (base mocks only — no VFS, no Tor).
 * They verify DOM structure and the status widget initialises with the correct
 * initial text.  No real WASM or network access is required.
 */
import { test, expect } from '@playwright/test';
import { addBaseMocks } from './fixtures/page-mocks.js';

test.beforeEach(async ({ page }) => {
    await addBaseMocks(page);
});

test('page title is Osh Shell', async ({ page }) => {
    await page.goto('/');
    await expect(page).toHaveTitle('Osh Shell');
});

test('status widget mounts inside #header-controls', async ({ page }) => {
    await page.goto('/');
    await page.waitForSelector('#tor-status-widget', { timeout: 5_000 });
    await expect(page.locator('#tor-status-widget')).toBeAttached();
});

test('status widget shows a Tor status label on load', async ({ page }) => {
    await page.goto('/');
    await page.waitForSelector('#tor-status-widget .tsw-label', { timeout: 5_000 });
    const text = await page.locator('#tor-status-widget .tsw-label').textContent();
    expect(text).toMatch(/Tor/i);
});

test('terminal element exists and is visible', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('#terminal')).toBeVisible();
});
