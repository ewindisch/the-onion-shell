/**
 * page.spec.js — Smoke tests: page loads, key elements exist.
 *
 * These tests use a minimal mock set (base mocks only — no VFS, no Tor).
 * They verify DOM structure and basic rendering.  No real WASM or network
 * access is required.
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

test('terminal element exists and is visible', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('#terminal')).toBeVisible();
});

test('header controls exist', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('#header-controls')).toBeAttached();
});
