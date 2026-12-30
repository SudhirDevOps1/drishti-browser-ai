import { describe, expect, it } from 'vitest';
import {
  extractDataApisFromRequests,
  flattenJsonLd,
  isNoiseApiUrl,
  isPlaceholderImageUrl,
  isUsableLinkUrl,
  parseJsonScriptSafely,
  pickBestCandidate,
  scoreExtractedItems,
  scoreJsonLdItems,
  sortJsonLdByPriority,
} from '../../apps/chrome-extension/src/utils/smart-extract';

describe('smart-extract cascade helpers', () => {
  it('filters analytics, telemetry, and static asset URLs as noise', () => {
    expect(isNoiseApiUrl('https://www.google-analytics.com/collect?v=2')).toBe(true);
    expect(isNoiseApiUrl('https://cdn.example.com/app.js')).toBe(true);
    expect(isNoiseApiUrl('https://api.example.com/v1/products?limit=20')).toBe(false);
  });

  it('extracts deduplicated live data APIs and ignores errors/noise', () => {
    const apis = extractDataApisFromRequests([
      { url: 'https://www.googletagmanager.com/gtm.js', method: 'GET', status: 200 },
      { url: 'https://api.shop.test/v1/items?page=1', method: 'GET', status: 200, contentType: 'application/json' },
      { url: 'https://api.shop.test/v1/items?page=2', method: 'GET', status: 200, contentType: 'application/json' },
      { url: 'https://api.shop.test/v1/broken', method: 'GET', status: 500, contentType: 'application/json' },
      { url: 'https://shop.test/graphql', method: 'POST', status: 200, contentType: 'application/json; charset=utf-8' },
    ]);
    expect(apis).toHaveLength(2);
    expect(apis[0].url).toContain('/v1/items');
    expect(apis[1].url).toContain('/graphql');
  });

  it('scores rich repeated item arrays above sparse or empty arrays', () => {
    expect(scoreExtractedItems([])).toBe(0);
    const rich = scoreExtractedItems([
      { title: 'Item 1', price: '$10', url: 'https://a.test/1' },
      { title: 'Item 2', price: '$20', url: 'https://a.test/2' },
      { title: 'Item 3', price: '$30', url: 'https://a.test/3' },
    ]);
    const sparse = scoreExtractedItems([{ title: 'Only' }]);
    expect(rich).toBeGreaterThan(sparse);
  });

  it('parses valid JSON safely without throwing on malformed scripts', () => {
    expect(parseJsonScriptSafely('{"ok":true}')).toEqual({ ok: true });
    expect(parseJsonScriptSafely('{not valid json')).toBeNull();
  });

  it('picks the highest-confidence extraction candidate', () => {
    const winner = pickBestCandidate([
      { strategy: 'article', score: 45 },
      { strategy: 'cards', score: 82 },
      { strategy: 'api', score: 70 },
    ]);
    expect(winner?.strategy).toBe('cards');
  });

  it('unwraps nested JSON-LD arrays and boosts Product schema score', () => {
    const flat = flattenJsonLd([[{ '@type': 'Product', name: 'POCO X8 Pro', offers: { price: 39999 } }]]);
    expect(flat).toHaveLength(1);
    expect(flat[0]['@type']).toBe('Product');
    expect(scoreJsonLdItems(flat)).toBeGreaterThanOrEqual(92);
  });

  it('sorts high-value schema types ahead of Organization/WebSite/BreadcrumbList', () => {
    const sorted = sortJsonLdByPriority([
      { '@type': 'Organization', name: 'Site' },
      { '@type': 'BreadcrumbList' },
      { '@type': 'MobileApplication', name: 'App' },
      { '@type': 'Product', name: 'iQOO Z11xa 5G' },
    ]);
    expect(sorted[0]['@type']).toBe('Product');
  });

  it('rejects placeholder spacer/avatar images and unusable javascript links', () => {
    expect(isPlaceholderImageUrl('https://www.gadgets360.com/static/mobile/images/spacer.png')).toBe(true);
    expect(isPlaceholderImageUrl('https://usrsyswsdl.vivoglobal.com/upload/avatar/user.jpg')).toBe(true);
    expect(isPlaceholderImageUrl('https://rukmini1.flixcart.com/image/1500/1500/phone.jpg')).toBe(false);
    expect(isUsableLinkUrl('javascript:void(0)')).toBe(false);
    expect(isUsableLinkUrl('#')).toBe(false);
    expect(isUsableLinkUrl('https://www.flipkart.com/p/123')).toBe(true);
  });
});
