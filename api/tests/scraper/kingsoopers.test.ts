import { describe, it, expect, vi, type MockInstance, beforeEach, afterEach } from 'vitest';
import { standardizeKingSoopersAd, StandardDeal, fetchWeeklyDeals, _resetTokenCache, _getKrogerPriceVariants, _fetchProductPrices, _fetchProductPricesByTerm, _resolveBogoFromWorkerData, toStoreLocalDate, NoCircularError, fetchCircularsList, scrapableCirculars } from '../../src/scraper/kingsoopers';

vi.mock('../../src/config', () => ({
  getKrogerCreds: vi.fn().mockResolvedValue({
    clientId: 'test-client-id',
    clientSecret: 'test-client-secret',
  }),
  getScraperWorkerConfig: vi.fn().mockResolvedValue({
    url: 'http://test-scraper-worker',
    apiKey: 'test-api-key',
  }),
}));

describe('standardizeKingSoopersAd', () => {
  describe('2FOR deals', () => {
    it('should parse _KRGR_FINAL COST WUB 2FOR with salePrice correctly', () => {
      // This is the bug case: "4 for $10" was incorrectly parsed as "4 for $5.79"
      const ad = {
        mainlineCopy: 'Coca-Cola Soft Drinks',
        pricingTemplate: '_KRGR_FINAL COST WUB 2FOR',
        salePrice: 10,
        quantity: 4,
        disclaimer: 'Regular retail is up to $5.79 each with Card.',
      };

      const result = standardizeKingSoopersAd(ad);

      expect(result.priceDisplay).toBe('4 for $10');
      expect(result.priceNumber).toBe(2.5);
      expect(result.quantity).toBe(4);
    });

    it('should parse _KRGR_2FOR with retailPrice correctly (no regression)', () => {
      const ad = {
        mainlineCopy: 'Cereal',
        pricingTemplate: '_KRGR_2FOR',
        retailPrice: '5',
        quantity: 2,
      };

      const result = standardizeKingSoopersAd(ad);

      expect(result.priceDisplay).toBe('2 for $5');
      expect(result.priceNumber).toBe(2.5);
      expect(result.quantity).toBe(2);
    });

    it('should default to quantity 2 for 2FOR when quantity is not specified', () => {
      const ad = {
        mainlineCopy: 'Chips',
        pricingTemplate: '_KRGR_2FOR',
        salePrice: 6,
      };

      const result = standardizeKingSoopersAd(ad);

      expect(result.priceDisplay).toBe('2 for $6');
      expect(result.priceNumber).toBe(3);
      expect(result.quantity).toBe(2);
    });
  });

  describe('BOGO deals', () => {
    it('should parse _KRGR_BOGO with retailPrice correctly', () => {
      const ad = {
        mainlineCopy: 'Ice Cream',
        pricingTemplate: '_KRGR_BOGO',
        retailPrice: '5.99',
        buyQuantity: 1,
        getQuantity: 1,
      };

      const result = standardizeKingSoopersAd(ad);

      expect(result.priceDisplay).toBe('Buy 1 Get 1 Free ($5.99 each)');
      expect(result.priceNumber).toBeCloseTo(2.995);
      expect(result.quantity).toBe(2);
    });

    it('should parse _KRGR_BOGO without price gracefully', () => {
      const ad = {
        mainlineCopy: 'Yogurt',
        pricingTemplate: '_KRGR_BOGO',
        buyQuantity: 1,
        getQuantity: 1,
      };

      const result = standardizeKingSoopersAd(ad);

      expect(result.priceDisplay).toBe('Buy 1 Get 1 Free');
      expect(result.priceNumber).toBeNull();
      expect(result.quantity).toBe(2);
    });
  });

  describe('BOGO % deals', () => {
    it('should parse _KRGR_BOGO % with percentOff correctly', () => {
      const ad = {
        mainlineCopy: 'Frozen Pizza',
        pricingTemplate: '_KRGR_BOGO %',
        retailPrice: '8',
        percentOff: 50,
        buyQuantity: 1,
        getQuantity: 1,
      };

      const result = standardizeKingSoopersAd(ad);

      expect(result.priceDisplay).toBe('Buy 1 Get 1 50% Off ($8 each)');
      // (8 * 1 + 8 * 0.5) / 2 = 12 / 2 = 6
      expect(result.priceNumber).toBe(6);
      expect(result.quantity).toBe(2);
    });

    it('should parse _KRGR_BOGO % without price gracefully', () => {
      const ad = {
        mainlineCopy: 'Bread',
        pricingTemplate: '_KRGR_BOGO %',
        percentOff: 50,
        buyQuantity: 1,
        getQuantity: 1,
      };

      const result = standardizeKingSoopersAd(ad);

      expect(result.priceDisplay).toBe('Buy 1 Get 1 50% Off');
      expect(result.priceNumber).toBeNull();
      expect(result.quantity).toBe(2);
    });
  });

  describe('price fallback behavior', () => {
    it('should prefer salePrice over retailPrice', () => {
      const ad = {
        mainlineCopy: 'Item',
        pricingTemplate: '_KRGR_2FOR',
        salePrice: 10,
        retailPrice: '8',
        quantity: 2,
      };

      const result = standardizeKingSoopersAd(ad);

      expect(result.priceDisplay).toBe('2 for $10');
      expect(result.priceNumber).toBe(5);
    });

    it('should fallback to retailPrice when salePrice is missing', () => {
      const ad = {
        mainlineCopy: 'Item',
        pricingTemplate: '_KRGR_2FOR',
        retailPrice: '8',
        quantity: 2,
      };

      const result = standardizeKingSoopersAd(ad);

      expect(result.priceDisplay).toBe('2 for $8');
      expect(result.priceNumber).toBe(4);
    });

    it('should fallback to disclaimer price when both salePrice and retailPrice are missing', () => {
      const ad = {
        mainlineCopy: 'Item',
        disclaimer: 'Regular retail is up to $7.49 each with Card.',
      };

      const result = standardizeKingSoopersAd(ad);

      expect(result.priceDisplay).toBe('$7.49');
      expect(result.priceNumber).toBe(7.49);
    });

    it('should show "See store for details" when no price is available', () => {
      const ad = {
        mainlineCopy: 'Mystery Item',
      };

      const result = standardizeKingSoopersAd(ad);

      expect(result.priceDisplay).toBe('See store for details');
      expect(result.priceNumber).toBeNull();
    });
  });

  describe('single item price display', () => {
    it('should display single item price correctly', () => {
      const ad = {
        mainlineCopy: 'Milk',
        salePrice: 3.99,
      };

      const result = standardizeKingSoopersAd(ad);

      expect(result.priceDisplay).toBe('$3.99');
      expect(result.priceNumber).toBe(3.99);
      expect(result.quantity).toBe(1);
    });

    it('should handle quantity > 1 without 2FOR template', () => {
      const ad = {
        mainlineCopy: 'Cans',
        salePrice: 5,
        quantity: 5,
      };

      const result = standardizeKingSoopersAd(ad);

      expect(result.priceDisplay).toBe('5 for $5');
      expect(result.priceNumber).toBe(1);
      expect(result.quantity).toBe(5);
    });
  });

  describe('standard deal fields', () => {
    it('should populate all standard deal fields', () => {
      const ad = {
        mainlineCopy: 'Test Product',
        underlineCopy: 'Product details',
        departments: [{ department: 'Grocery' }],
        salePrice: 2.99,
        loyaltyIndicator: 'CARD_REQUIRED',
        images: [{ url: 'https://example.com/image.jpg' }],
      };

      const result = standardizeKingSoopersAd(ad);

      expect(result.store).toBe('King Soopers');
      expect(result.name).toBe('Test Product');
      expect(result.details).toBe('Product details');
      expect(result.dept).toBe('Grocery');
      expect(result.loyalty).toBe('CARD_REQUIRED');
      expect(result.image).toBe('https://example.com/image.jpg');
    });

    it('should use description as fallback when underlineCopy is missing', () => {
      const ad = {
        mainlineCopy: 'Test Product',
        description: 'Fallback description',
        salePrice: 1.99,
      };

      const result = standardizeKingSoopersAd(ad);

      expect(result.details).toBe('Fallback description');
    });

    it('should handle multiple departments', () => {
      const ad = {
        mainlineCopy: 'Multi-dept Item',
        departments: [{ department: 'Grocery' }, { department: 'Bakery' }],
        salePrice: 4.99,
      };

      const result = standardizeKingSoopersAd(ad);

      expect(result.dept).toBe('Grocery, Bakery');
    });
  });
});

// Helper shared across fetchWeeklyDeals tests
const WORKER_URL = 'http://test-scraper-worker/scrape/kingsoopers';
const TOKEN_URL = 'https://api.kroger.com/v1/connect/oauth2/token';

function mockResponse(body: unknown, ok = true, status?: number): Response {
  return {
    ok,
    status: status ?? (ok ? 200 : 500),
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  } as Response;
}

function tokenResponse(): Response {
  return mockResponse({ access_token: 'test-token', expires_in: 1800 });
}

function isProductUrl(url: string): boolean {
  return url.includes('api.kroger.com/v1/products') && url.includes('filter.productId=');
}

function isTokenUrl(url: string): boolean {
  return url.includes(TOKEN_URL);
}

function isWorkerUrl(url: string): boolean {
  return url === WORKER_URL;
}

describe('fetchWeeklyDeals - BOGO price resolution', () => {
  let fetchSpy: MockInstance<typeof global.fetch>;

  beforeEach(() => {
    fetchSpy = vi.spyOn(global, 'fetch');
    _resetTokenCache();
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  it('should resolve price using min and attach variants with multiple products', async () => {
    fetchSpy.mockImplementation(async (input) => {
      const url = input.toString();

      if (isWorkerUrl(url)) {
        return mockResponse({
          circularId: 'circ-1',
          circularDates: { startDate: '2024-01-01', endDate: '2024-01-07' },
          timezone: 'America/Denver',
          deals: [{
            store: 'King Soopers',
            name: 'Ice Cream',
            details: undefined,
            dept: '',
            priceDisplay: 'Buy 1 Get 1 Free',
            priceNumber: null,
            quantity: 2,
            loyalty: undefined,
            image: undefined,
          }],
          bogoData: [{
            dealIndex: 0,
            ad: { id: 'deal-123', mainlineCopy: 'Ice Cream', pricingTemplate: '_KRGR_BOGO', buyQuantity: 1, getQuantity: 1 },
            upcs: ['0007283008114', '0007283008115', '0007283008116'],
            dealDetails: { data: { shoppableWeeklyDealDetails: { upcs: [{ upc: '0007283008114' }, { upc: '0007283008115' }, { upc: '0007283008116' }] } } },
          }],
        });
      }

      if (isTokenUrl(url)) return tokenResponse();

      if (isProductUrl(url)) {
        return mockResponse({
          data: [
            { upc: '0007283008114', description: 'Tillamook Vanilla Bean Ice Cream', items: [{ price: { regular: 7.49 } }] },
            { upc: '0007283008115', description: 'Tillamook Marionberry Pie', items: [{ price: { regular: 7.49 } }] },
            { upc: '0007283008116', description: 'Tillamook Extra Creamy Vanilla', items: [{ price: { regular: 6.99 } }] },
          ],
        });
      }

      return mockResponse({}, false);
    });

    const result = await fetchWeeklyDeals({ type: 'kingsoopers', storeId: 'store-1', facilityId: 'fac-1' });
    const deals = result.deals;

    expect(deals).toHaveLength(1);
    // Uses min price (6.99) for priceNumber
    expect(deals[0].priceNumber).toBeCloseTo(3.495); // 6.99 / 2
    // Shows price range in display
    expect(deals[0].priceDisplay).toBe('Buy 1 Get 1 Free ($6.99 - $7.49 each)');
    expect(deals[0].quantity).toBe(2);
    // Attaches sorted variants with example product names
    expect(deals[0].priceVariants).toEqual([
      { price: 6.99, example: 'Tillamook Extra Creamy Vanilla' },
      { price: 7.49, example: 'Tillamook Vanilla Bean Ice Cream' },
    ]);
  });

  it('should resolve single-price BOGO without range in display', async () => {
    fetchSpy.mockImplementation(async (input) => {
      const url = input.toString();

      if (isWorkerUrl(url)) {
        return mockResponse({
          circularId: 'circ-1',
          circularDates: { startDate: '2024-01-01', endDate: '2024-01-07' },
          timezone: 'America/Denver',
          deals: [{
            store: 'King Soopers',
            name: 'Yogurt',
            details: undefined,
            dept: '',
            priceDisplay: 'Buy 1 Get 1 Free',
            priceNumber: null,
            quantity: 2,
            loyalty: undefined,
            image: undefined,
          }],
          bogoData: [{
            dealIndex: 0,
            ad: { id: 'deal-single', mainlineCopy: 'Yogurt', pricingTemplate: '_KRGR_BOGO', buyQuantity: 1, getQuantity: 1 },
            upcs: ['0001111041700'],
            dealDetails: { data: { shoppableWeeklyDealDetails: { upcs: [{ upc: '0001111041700' }] } } },
          }],
        });
      }

      if (isTokenUrl(url)) return tokenResponse();

      if (isProductUrl(url)) {
        return mockResponse({
          data: [
            { upc: '0001111041700', description: 'Chobani Greek Yogurt', items: [{ price: { regular: 5.99 } }] },
          ],
        });
      }

      return mockResponse({}, false);
    });

    const result = await fetchWeeklyDeals({ type: 'kingsoopers', storeId: 'store-1', facilityId: 'fac-1' });
    const deals = result.deals;

    expect(deals).toHaveLength(1);
    expect(deals[0].priceNumber).toBeCloseTo(2.995); // 5.99 / 2
    expect(deals[0].priceDisplay).toBe('Buy 1 Get 1 Free ($5.99 each)');
    expect(deals[0].priceVariants).toEqual([
      { price: 5.99, example: 'Chobani Greek Yogurt' },
    ]);
  });

  it('should compute effective per-unit price for weight-sold items', async () => {
    fetchSpy.mockImplementation(async (input) => {
      const url = input.toString();

      if (isWorkerUrl(url)) {
        return mockResponse({
          circularId: 'circ-1',
          circularDates: { startDate: '2024-01-01', endDate: '2024-01-07' },
          timezone: 'America/Denver',
          deals: [{
            store: 'King Soopers',
            name: 'Chicken Breast',
            details: undefined,
            dept: '',
            priceDisplay: 'Buy 1 Get 1 Free',
            priceNumber: null,
            quantity: 2,
            loyalty: undefined,
            image: undefined,
          }],
          bogoData: [{
            dealIndex: 0,
            ad: { id: 'deal-chicken', mainlineCopy: 'Chicken Breast', pricingTemplate: '_KRGR_BOGO', buyQuantity: 1, getQuantity: 1 },
            upcs: ['0027061550000', '0027061550001'],
            dealDetails: { data: { shoppableWeeklyDealDetails: { upcs: [{ upc: '0027061550000' }, { upc: '0027061550001' }] } } },
          }],
        });
      }

      if (isTokenUrl(url)) return tokenResponse();

      if (isProductUrl(url)) {
        return mockResponse({
          data: [
            {
              upc: '0027061550000',
              description: 'Heritage Farm Chicken Breast',
              items: [{ price: { regular: 5.49 }, soldBy: 'WEIGHT' }],
              itemInformation: { averageWeightPerUnit: '3.24 [lb_av]' },
            },
            {
              upc: '0027061550001',
              description: 'Heritage Farm Chicken Thighs',
              items: [{ price: { regular: 5.49 }, soldBy: 'WEIGHT' }],
              itemInformation: { averageWeightPerUnit: '2.50 [lb_av]' },
            },
          ],
        });
      }

      return mockResponse({}, false);
    });

    const { deals } = await fetchWeeklyDeals({ type: 'kingsoopers', storeId: 'store-1', facilityId: 'fac-1' });

    expect(deals).toHaveLength(1);
    // Min effective price: 5.49 * 2.50 = 13.73, BOGO: 13.73 / 2 = 6.865
    expect(deals[0].priceNumber).toBeCloseTo(6.8625);
    expect(deals[0].priceDisplay).toBe('Buy 1 Get 1 Free ($13.73 - $17.79 each)');
    expect(deals[0].priceVariants).toEqual([
      { price: 13.73, example: 'Heritage Farm Chicken Thighs', perLb: 5.49, avgWeight: 2.5 },
      { price: 17.79, example: 'Heritage Farm Chicken Breast', perLb: 5.49, avgWeight: 3.24 },
    ]);
  });

  it('should retain null price when worker returns empty upcs for BOGO deal', async () => {
    fetchSpy.mockImplementation(async (input) => {
      const url = input.toString();

      if (isWorkerUrl(url)) {
        return mockResponse({
          circularId: 'circ-1',
          circularDates: { startDate: '2024-01-01', endDate: '2024-01-07' },
          timezone: 'America/Denver',
          deals: [{
            store: 'King Soopers',
            name: 'Ice Cream',
            details: undefined,
            dept: '',
            priceDisplay: 'Buy 1 Get 1 Free',
            priceNumber: null,
            quantity: 2,
            loyalty: undefined,
            image: undefined,
          }],
          bogoData: [{
            dealIndex: 0,
            ad: { id: 'deal-456', mainlineCopy: 'Ice Cream', pricingTemplate: '_KRGR_BOGO', buyQuantity: 1, getQuantity: 1 },
            upcs: [],
            dealDetails: { data: { shoppableWeeklyDealDetails: {} } },
          }],
        });
      }

      return mockResponse({}, false);
    });

    const { deals } = await fetchWeeklyDeals({ type: 'kingsoopers', storeId: 'store-1', facilityId: 'fac-1' });

    expect(deals).toHaveLength(1);
    expect(deals[0].priceNumber).toBeNull();
    expect(deals[0].priceDisplay).toBe('Buy 1 Get 1 Free');
  });

  it('should retain null price when product endpoint fails', async () => {
    fetchSpy.mockImplementation(async (input) => {
      const url = input.toString();

      if (isWorkerUrl(url)) {
        return mockResponse({
          circularId: 'circ-1',
          circularDates: { startDate: '2024-01-01', endDate: '2024-01-07' },
          timezone: 'America/Denver',
          deals: [{
            store: 'King Soopers',
            name: 'Cheese',
            details: undefined,
            dept: '',
            priceDisplay: 'Buy 1 Get 1 Free',
            priceNumber: null,
            quantity: 2,
            loyalty: undefined,
            image: undefined,
          }],
          bogoData: [{
            dealIndex: 0,
            ad: { id: 'deal-789', mainlineCopy: 'Cheese', pricingTemplate: '_KRGR_BOGO', buyQuantity: 1, getQuantity: 1 },
            upcs: ['0001111099999'],
            dealDetails: { data: { shoppableWeeklyDealDetails: { upcs: [{ upc: '0001111099999' }] } } },
          }],
        });
      }

      if (isTokenUrl(url)) return tokenResponse();

      // Product endpoint fails
      if (isProductUrl(url)) {
        return mockResponse({}, false);
      }

      return mockResponse({}, false);
    });

    const { deals } = await fetchWeeklyDeals({ type: 'kingsoopers', storeId: 'store-1', facilityId: 'fac-1' });

    expect(deals).toHaveLength(1);
    expect(deals[0].priceNumber).toBeNull();
    expect(deals[0].priceDisplay).toBe('Buy 1 Get 1 Free');
  });

  it('should not attempt resolution when worker returns empty bogoData', async () => {
    fetchSpy.mockImplementation(async (input) => {
      const url = input.toString();

      if (isWorkerUrl(url)) {
        return mockResponse({
          circularId: 'circ-1',
          circularDates: { startDate: '2024-01-01', endDate: '2024-01-07' },
          timezone: 'America/Denver',
          deals: [{
            store: 'King Soopers',
            name: 'Mystery Item',
            details: undefined,
            dept: '',
            priceDisplay: 'See store for details',
            priceNumber: null,
            quantity: 1,
            loyalty: undefined,
            image: undefined,
          }],
          bogoData: [],
        });
      }

      // Should never be called
      throw new Error('Unexpected fetch call: ' + url);
    });

    const result = await fetchWeeklyDeals({ type: 'kingsoopers', storeId: 'store-1', facilityId: 'fac-1' });
    const deals = result.deals;

    expect(deals).toHaveLength(1);
    expect(deals[0].priceNumber).toBeNull();
    expect(deals[0].priceDisplay).toBe('See store for details');
    // Only the worker fetch should have been called
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('should fallback to term search when UPC lookup returns partial results', async () => {
    fetchSpy.mockImplementation(async (input) => {
      const url = input.toString();

      if (isWorkerUrl(url)) {
        return mockResponse({
          circularId: 'circ-1',
          circularDates: { startDate: '2024-01-01', endDate: '2024-01-07' },
          timezone: 'America/Denver',
          deals: [{
            store: 'King Soopers',
            name: 'Tostitos',
            details: '5-8 oz',
            dept: '',
            priceDisplay: 'Buy 1 Get 1 Free',
            priceNumber: null,
            quantity: 2,
            loyalty: undefined,
            image: undefined,
          }],
          bogoData: [{
            dealIndex: 0,
            ad: { id: 'deal-fallback', mainlineCopy: 'Tostitos', underlineCopy: '5-8 oz', pricingTemplate: '_KRGR_BOGO', buyQuantity: 1, getQuantity: 1 },
            upcs: ['UPC-A', 'UPC-B'],
            dealDetails: {
              data: {
                shoppableWeeklyDealDetails: {
                  mainlineCopy: 'Tostitos',
                  underlineCopy: '5-8 oz',
                  upcs: [{ upc: 'UPC-A' }, { upc: 'UPC-B' }],
                },
              },
            },
          }],
        });
      }

      if (isTokenUrl(url)) return tokenResponse();

      // UPC lookup returns only 1 of 2
      if (url.includes('api.kroger.com/v1/products') && url.includes('filter.productId=')) {
        return mockResponse({
          data: [
            { upc: 'UPC-A', description: 'Tostitos Scoops', items: [{ price: { regular: 4.99 } }] },
          ],
          meta: { pagination: { start: 0, limit: 50, total: 1 } },
        });
      }

      // Term search finds the missing UPC
      if (url.includes('api.kroger.com/v1/products') && url.includes('filter.term=')) {
        return mockResponse({
          data: [
            { upc: 'UPC-A', description: 'Tostitos Scoops', items: [{ price: { regular: 4.99 } }] },
            { upc: 'UPC-B', description: 'Tostitos Rounds', items: [{ price: { regular: 3.99 } }] },
          ],
          meta: { pagination: { start: 0, limit: 50, total: 2 } },
        });
      }

      return mockResponse({}, false);
    });

    const { deals } = await fetchWeeklyDeals({ type: 'kingsoopers', storeId: 'store-1', facilityId: 'fac-1' });

    expect(deals).toHaveLength(1);
    expect(deals[0].priceVariants).toEqual([
      { price: 3.99, example: 'Tostitos Rounds' },
      { price: 4.99, example: 'Tostitos Scoops' },
    ]);
    expect(deals[0].priceNumber).toBeCloseTo(1.995); // 3.99 / 2
    expect(deals[0].priceDisplay).toBe('Buy 1 Get 1 Free ($3.99 - $4.99 each)');
  });

  it('should retain null price when both UPC and term lookups return no prices', async () => {
    fetchSpy.mockImplementation(async (input) => {
      const url = input.toString();

      if (isWorkerUrl(url)) {
        return mockResponse({
          circularId: 'circ-1',
          circularDates: { startDate: '2024-01-01', endDate: '2024-01-07' },
          timezone: 'America/Denver',
          deals: [{
            store: 'King Soopers',
            name: 'Rare Item',
            details: 'Limited edition',
            dept: '',
            priceDisplay: 'Buy 1 Get 1 Free',
            priceNumber: null,
            quantity: 2,
            loyalty: undefined,
            image: undefined,
          }],
          bogoData: [{
            dealIndex: 0,
            ad: { id: 'deal-empty', mainlineCopy: 'Rare Item', underlineCopy: 'Limited edition', pricingTemplate: '_KRGR_BOGO', buyQuantity: 1, getQuantity: 1 },
            upcs: ['UPC-MISSING'],
            dealDetails: {
              data: {
                shoppableWeeklyDealDetails: {
                  mainlineCopy: 'Rare Item',
                  underlineCopy: 'Limited edition',
                  upcs: [{ upc: 'UPC-MISSING' }],
                },
              },
            },
          }],
        });
      }

      if (isTokenUrl(url)) return tokenResponse();

      // Both UPC and term lookups return empty
      if (url.includes('api.kroger.com/v1/products')) {
        return mockResponse({
          data: [],
          meta: { pagination: { start: 0, limit: 50, total: 0 } },
        });
      }

      return mockResponse({}, false);
    });

    const { deals } = await fetchWeeklyDeals({ type: 'kingsoopers', storeId: 'store-1', facilityId: 'fac-1' });

    expect(deals).toHaveLength(1);
    expect(deals[0].priceNumber).toBeNull();
    expect(deals[0].priceDisplay).toBe('Buy 1 Get 1 Free');
    expect(deals[0].priceVariants).toBeUndefined();
  });

  it('should not re-fetch for BOGO deal that already has retailPrice (worker returns empty bogoData)', async () => {
    fetchSpy.mockImplementation(async (input) => {
      const url = input.toString();

      if (isWorkerUrl(url)) {
        return mockResponse({
          circularId: 'circ-1',
          circularDates: { startDate: '2024-01-01', endDate: '2024-01-07' },
          timezone: 'America/Denver',
          deals: [{
            store: 'King Soopers',
            name: 'Ice Cream',
            details: undefined,
            dept: '',
            priceDisplay: 'Buy 1 Get 1 Free ($5.99 each)',
            priceNumber: 2.995,
            quantity: 2,
            loyalty: undefined,
            image: undefined,
          }],
          bogoData: [],
        });
      }

      // Should never be called — already has price
      throw new Error('Unexpected fetch call: ' + url);
    });

    const result = await fetchWeeklyDeals({ type: 'kingsoopers', storeId: 'store-1', facilityId: 'fac-1' });
    const deals = result.deals;

    expect(deals).toHaveLength(1);
    expect(deals[0].priceNumber).toBeCloseTo(2.995); // 5.99 / 2
    expect(deals[0].priceDisplay).toBe('Buy 1 Get 1 Free ($5.99 each)');
    // Only the worker fetch should have been called
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

describe('_resolveBogoFromWorkerData', () => {
  let fetchSpy: MockInstance<typeof global.fetch>;

  beforeEach(() => {
    fetchSpy = vi.spyOn(global, 'fetch');
    _resetTokenCache();
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  it('should resolve BOGO prices from worker-provided upcs and update deals in place', async () => {
    fetchSpy.mockImplementation(async (input) => {
      const url = input.toString();

      if (url.includes(TOKEN_URL)) {
        return mockResponse({ access_token: 'test-token', expires_in: 1800 });
      }

      if (url.includes('api.kroger.com/v1/products') && url.includes('filter.productId=')) {
        return mockResponse({
          data: [
            { upc: 'UPC-1', description: 'Brand A Ice Cream', items: [{ price: { regular: 6.99 } }] },
            { upc: 'UPC-2', description: 'Brand B Ice Cream', items: [{ price: { regular: 7.99 } }] },
          ],
          meta: { pagination: { start: 0, limit: 50, total: 2 } },
        });
      }

      return mockResponse({}, false);
    });

    const deals: StandardDeal[] = [{
      store: 'King Soopers',
      name: 'Ice Cream',
      details: undefined,
      dept: '',
      priceDisplay: 'Buy 1 Get 1 Free',
      priceNumber: null,
      quantity: 2,
      loyalty: undefined,
      image: undefined,
    }];

    const bogoData = [{
      dealIndex: 0,
      ad: { id: 'deal-1', mainlineCopy: 'Ice Cream', pricingTemplate: '_KRGR_BOGO', buyQuantity: 1, getQuantity: 1 },
      upcs: ['UPC-1', 'UPC-2'],
      dealDetails: { data: { shoppableWeeklyDealDetails: { upcs: [{ upc: 'UPC-1' }, { upc: 'UPC-2' }] } } },
    }];

    await _resolveBogoFromWorkerData(deals, bogoData, 'fac-1');

    expect(deals[0].priceNumber).toBeCloseTo(3.495); // 6.99 / 2
    expect(deals[0].priceDisplay).toBe('Buy 1 Get 1 Free ($6.99 - $7.99 each)');
    expect(deals[0].priceVariants).toEqual([
      { price: 6.99, example: 'Brand A Ice Cream' },
      { price: 7.99, example: 'Brand B Ice Cream' },
    ]);
  });

  it('should be a no-op when bogoData is empty', async () => {
    const deals: StandardDeal[] = [{
      store: 'King Soopers',
      name: 'Chips',
      details: undefined,
      dept: '',
      priceDisplay: '$3.99',
      priceNumber: 3.99,
      quantity: 1,
      loyalty: undefined,
      image: undefined,
    }];

    await _resolveBogoFromWorkerData(deals, [], 'fac-1');

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(deals[0].priceNumber).toBe(3.99);
  });
});

describe('_getKrogerPriceVariants', () => {
  let fetchSpy: MockInstance<typeof global.fetch>;

  beforeEach(() => {
    fetchSpy = vi.spyOn(global, 'fetch');
    _resetTokenCache();
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  it('should paginate when total > start + limit', async () => {
    fetchSpy.mockImplementation(async (input) => {
      const url = input.toString();

      if (url.includes('oauth2/token')) {
        return mockResponse({ access_token: 'test-token', expires_in: 1800 });
      }

      if (url.includes('api.kroger.com/v1/products')) {
        const params = new URL(url).searchParams;
        const start = parseInt(params.get('filter.start') || '0');

        if (start === 0) {
          return mockResponse({
            data: [
              { upc: '001', description: 'Product A', items: [{ price: { regular: 1.99 } }] },
              { upc: '002', description: 'Product B', items: [{ price: { regular: 2.99 } }] },
            ],
            meta: { pagination: { start: 0, limit: 2, total: 3 } },
          });
        } else {
          return mockResponse({
            data: [
              { upc: '003', description: 'Product C', items: [{ price: { regular: 3.99 } }] },
            ],
            meta: { pagination: { start: 2, limit: 2, total: 3 } },
          });
        }
      }

      return mockResponse({}, false);
    });

    const result = await _getKrogerPriceVariants({
      'filter.term': 'test',
      'filter.locationId': 'loc-1',
      'filter.limit': '2',
    });

    expect(Object.keys(result)).toHaveLength(3);
    expect(result['001']).toEqual({ price: 1.99, example: 'Product A' });
    expect(result['002']).toEqual({ price: 2.99, example: 'Product B' });
    expect(result['003']).toEqual({ price: 3.99, example: 'Product C' });
  });

  it('should not paginate when total <= start + limit', async () => {
    let productCallCount = 0;

    fetchSpy.mockImplementation(async (input) => {
      const url = input.toString();

      if (url.includes('oauth2/token')) {
        return mockResponse({ access_token: 'test-token', expires_in: 1800 });
      }

      if (url.includes('api.kroger.com/v1/products')) {
        productCallCount++;
        return mockResponse({
          data: [
            { upc: '001', description: 'Product A', items: [{ price: { regular: 1.99 } }] },
          ],
          meta: { pagination: { start: 0, limit: 50, total: 1 } },
        });
      }

      return mockResponse({}, false);
    });

    const result = await _getKrogerPriceVariants({
      'filter.term': 'test',
      'filter.locationId': 'loc-1',
    });

    expect(Object.keys(result)).toHaveLength(1);
    expect(productCallCount).toBe(1);
  });
});

describe('_fetchProductPrices', () => {
  let fetchSpy: MockInstance<typeof global.fetch>;

  beforeEach(() => {
    fetchSpy = vi.spyOn(global, 'fetch');
    _resetTokenCache();
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  it('should split UPCs into batches of 10 and merge results', async () => {
    const batchProductIds: string[][] = [];

    fetchSpy.mockImplementation(async (input) => {
      const url = input.toString();

      if (url.includes('oauth2/token')) {
        return mockResponse({ access_token: 'test-token', expires_in: 1800 });
      }

      if (url.includes('api.kroger.com/v1/products')) {
        const params = new URL(url).searchParams;
        const ids = params.get('filter.productId')?.split(',') || [];
        batchProductIds.push(ids);

        return mockResponse({
          data: ids.map((id, i) => ({
            upc: id,
            description: `Product ${id}`,
            items: [{ price: { regular: 1.00 + i * 0.01 } }],
          })),
          meta: { pagination: { start: 0, limit: 50, total: ids.length } },
        });
      }

      return mockResponse({}, false);
    });

    // 12 UPCs => 2 batches (10 + 2)
    const upcs = Array.from({ length: 12 }, (_, i) => `UPC${String(i).padStart(3, '0')}`);
    const result = await _fetchProductPrices(upcs, 'loc-1');

    expect(batchProductIds).toHaveLength(2);
    expect(batchProductIds[0]).toHaveLength(10);
    expect(batchProductIds[1]).toHaveLength(2);
    expect(Object.keys(result)).toHaveLength(12);
  });
});

describe('_fetchProductPricesByTerm', () => {
  let fetchSpy: MockInstance<typeof global.fetch>;

  beforeEach(() => {
    fetchSpy = vi.spyOn(global, 'fetch');
    _resetTokenCache();
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  it('should split on " or " and search multiple terms, filtering to deal UPCs', async () => {
    const searchedTerms: string[] = [];

    fetchSpy.mockImplementation(async (input) => {
      const url = input.toString();

      if (url.includes('oauth2/token')) {
        return mockResponse({ access_token: 'test-token', expires_in: 1800 });
      }

      if (url.includes('api.kroger.com/v1/products') && url.includes('filter.term=')) {
        const params = new URL(url).searchParams;
        const term = params.get('filter.term')!;
        searchedTerms.push(term);

        if (term.includes('Tostitos')) {
          return mockResponse({
            data: [
              { upc: 'UPC-TOSTITOS', description: 'Tostitos Chips', items: [{ price: { regular: 4.99 } }] },
              { upc: 'UPC-UNRELATED', description: 'Unrelated Product', items: [{ price: { regular: 9.99 } }] },
            ],
            meta: { pagination: { start: 0, limit: 50, total: 2 } },
          });
        }

        if (term.includes('Doritos')) {
          return mockResponse({
            data: [
              { upc: 'UPC-DORITOS', description: 'Doritos Nacho', items: [{ price: { regular: 3.99 } }] },
            ],
            meta: { pagination: { start: 0, limit: 50, total: 1 } },
          });
        }

        return mockResponse({ data: [], meta: { pagination: { start: 0, limit: 50, total: 0 } } });
      }

      return mockResponse({}, false);
    });

    const dealDetails = {
      data: {
        shoppableWeeklyDealDetails: {
          mainlineCopy: 'Tostitos',
          underlineCopy: '5-8 oz or Doritos, 9-10.75 oz',
          upcs: [{ upc: 'UPC-TOSTITOS' }, { upc: 'UPC-DORITOS' }],
        },
      },
    };

    const result = await _fetchProductPricesByTerm(dealDetails, 'loc-1');

    expect(searchedTerms).toHaveLength(2);
    expect(Object.keys(result)).toHaveLength(2);
    expect(result['UPC-TOSTITOS']).toBeDefined();
    expect(result['UPC-DORITOS']).toBeDefined();
    expect(result['UPC-UNRELATED']).toBeUndefined();
  });

  it('should use full mainline as search term when no " or " in underline', async () => {
    const searchedTerms: string[] = [];

    fetchSpy.mockImplementation(async (input) => {
      const url = input.toString();

      if (url.includes('oauth2/token')) {
        return mockResponse({ access_token: 'test-token', expires_in: 1800 });
      }

      if (url.includes('api.kroger.com/v1/products') && url.includes('filter.term=')) {
        const params = new URL(url).searchParams;
        searchedTerms.push(params.get('filter.term')!);

        return mockResponse({
          data: [
            { upc: 'UPC-ICE1', description: 'Tillamook Vanilla', items: [{ price: { regular: 7.49 } }] },
            { upc: 'UPC-ICE2', description: 'Tillamook Chocolate', items: [{ price: { regular: 7.49 } }] },
          ],
          meta: { pagination: { start: 0, limit: 50, total: 2 } },
        });
      }

      return mockResponse({}, false);
    });

    const dealDetails = {
      data: {
        shoppableWeeklyDealDetails: {
          mainlineCopy: 'Tillamook Ice Cream',
          underlineCopy: 'Select Varieties, 6.88-21 oz',
          upcs: [{ upc: 'UPC-ICE1' }, { upc: 'UPC-ICE2' }],
        },
      },
    };

    const result = await _fetchProductPricesByTerm(dealDetails, 'loc-1');

    expect(searchedTerms).toHaveLength(1);
    expect(searchedTerms[0]).toBe('Tillamook Ice Cream');
    expect(Object.keys(result)).toHaveLength(2);
  });
});

describe('toStoreLocalDate', () => {
  it('passes plain YYYY-MM-DD through unchanged', () => {
    expect(toStoreLocalDate('2026-01-27', 'America/Denver')).toBe('2026-01-27');
  });

  it('converts a Mountain-midnight ISO timestamp to the same local date (MST/UTC-7)', () => {
    // Winter: midnight MST = T07:00:00Z
    expect(toStoreLocalDate('2026-02-18T07:00:00Z', 'America/Denver')).toBe('2026-02-18');
  });

  it('converts an end-of-day Mountain ISO timestamp to the correct local date (MST)', () => {
    // 2026-02-25T06:59:59Z = 2026-02-24T23:59:59 MST — date should be Feb 24, not Feb 25
    expect(toStoreLocalDate('2026-02-25T06:59:59Z', 'America/Denver')).toBe('2026-02-24');
  });

  it('handles Mountain Daylight Time (UTC-6)', () => {
    // 2026-05-13T06:00:00Z = 2026-05-13T00:00:00 MDT (Wed) — King Soopers payload from the spec
    expect(toStoreLocalDate('2026-05-13T06:00:00Z', 'America/Denver')).toBe('2026-05-13');
    expect(toStoreLocalDate('2026-05-20T05:59:59Z', 'America/Denver')).toBe('2026-05-19');
  });

  it('respects the timezone argument (Pacific instead of Mountain)', () => {
    // 2026-02-18T08:00:00Z = 2026-02-18T00:00:00 PST (midnight Pacific)
    expect(toStoreLocalDate('2026-02-18T08:00:00Z', 'America/Los_Angeles')).toBe('2026-02-18');
    // Same instant under Denver TZ is 2026-02-18T01:00:00 MST — same date
    expect(toStoreLocalDate('2026-02-18T08:00:00Z', 'America/Denver')).toBe('2026-02-18');
  });
});

describe('callScraperWorker (via fetchWeeklyDeals) error handling', () => {
  let fetchSpy: MockInstance<typeof global.fetch>;

  beforeEach(() => {
    fetchSpy = vi.spyOn(global, 'fetch');
    _resetTokenCache();
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  it('throws NoCircularError when worker returns 404 with a JSON error body', async () => {
    fetchSpy.mockImplementation(async () =>
      mockResponse({ error: 'No preview weekly ad circular found' }, false, 404)
    );

    await expect(
      fetchWeeklyDeals({ type: 'kingsoopers', storeId: 'store-1', facilityId: 'fac-1' }, { preview: true })
    ).rejects.toBeInstanceOf(NoCircularError);

    await expect(
      fetchWeeklyDeals({ type: 'kingsoopers', storeId: 'store-1', facilityId: 'fac-1' }, { preview: true })
    ).rejects.toMatchObject({ message: 'No preview weekly ad circular found' });
  });

  it('throws NoCircularError with raw body when worker returns 404 with non-JSON', async () => {
    fetchSpy.mockImplementation(async () => ({
      ok: false,
      status: 404,
      json: () => Promise.resolve({}),
      text: () => Promise.resolve('plain text not found'),
    } as Response));

    await expect(
      fetchWeeklyDeals({ type: 'kingsoopers', storeId: 'store-1', facilityId: 'fac-1' }, { preview: true })
    ).rejects.toMatchObject({ name: 'NoCircularError', message: 'plain text not found' });
  });

  it('throws a generic Error (not NoCircularError) when worker returns 500', async () => {
    fetchSpy.mockImplementation(async () =>
      mockResponse({ error: 'kaboom' }, false, 500)
    );

    const promise = fetchWeeklyDeals({ type: 'kingsoopers', storeId: 'store-1', facilityId: 'fac-1' });
    await expect(promise).rejects.toThrow(/Scraper worker error: 500/);
    await expect(promise).rejects.not.toBeInstanceOf(NoCircularError);
  });
});

describe('fetchCircularsList', () => {
  let fetchSpy: MockInstance<typeof global.fetch>;

  beforeEach(() => {
    fetchSpy = vi.spyOn(global, 'fetch');
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  it('returns the parsed circulars list from the worker', async () => {
    const summaries = [
      { circularId: 'c-current', previewCircular: false, startDate: '2026-05-13T06:00:00Z', endDate: '2026-05-20T05:59:59Z', timezone: 'America/Denver' },
      { circularId: 'c-preview', previewCircular: true,  startDate: '2026-05-20T06:00:00Z', endDate: '2026-05-27T05:59:59Z', timezone: 'America/Denver' },
    ];

    fetchSpy.mockImplementation(async (input) => {
      const url = input.toString();
      expect(url).toMatch(/\/scrape\/kingsoopers\/circulars$/);
      return mockResponse({ circulars: summaries });
    });

    const result = await fetchCircularsList({ type: 'kingsoopers', storeId: 'store-1', facilityId: 'fac-1' });
    expect(result).toEqual(summaries);
  });

  it('throws on worker non-2xx', async () => {
    fetchSpy.mockImplementation(async () => mockResponse({ error: 'oops' }, false, 500));
    await expect(
      fetchCircularsList({ type: 'kingsoopers', storeId: 'store-1', facilityId: 'fac-1' })
    ).rejects.toThrow(/Scraper worker error: 500/);
  });
});

describe('scrapableCirculars', () => {
  // Thanksgiving 2026 in Mountain time: holiday ad Wed Nov 18 → Thu Nov 26,
  // next ad Fri Nov 27 → Tue Dec 1, listed by Kroger as the preview.
  const holiday = { circularId: 'holiday', previewCircular: false, startDate: '2026-11-18T07:00:00Z', endDate: '2026-11-27T06:59:59Z', timezone: 'America/Denver' };
  const next = { circularId: 'next', previewCircular: true, startDate: '2026-11-27T07:00:00Z', endDate: '2026-12-02T06:59:59Z', timezone: 'America/Denver' };

  it('lists the current and preview ads with store-local dates and weekIds', () => {
    expect(scrapableCirculars([next, holiday])).toEqual([
      { circularId: 'holiday', previewCircular: false, startDate: '2026-11-18', endDate: '2026-11-26', weekId: '2026-W47' },
      { circularId: 'next', previewCircular: true, startDate: '2026-11-27', endDate: '2026-12-01', weekId: '2026-W48' },
    ]);
  });

  it('keeps only the first ad per flag, which is the one the scraper-worker picks', () => {
    expect(scrapableCirculars([next, { ...next, circularId: 'second-preview' }]).map((c) => c.circularId)).toEqual(['next']);
  });

  it('returns nothing for an empty list', () => {
    expect(scrapableCirculars([])).toEqual([]);
  });
});

describe('scraper-worker refusals', () => {
  const ids = { type: 'kingsoopers' as const, storeId: 'store-1', facilityId: 'fac-1' };
  const respond = (status: number, body: string) =>
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body, { status })));

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([403, 429])('maps upstreamStatus %i to UpstreamRefusedError on both endpoints', async (upstreamStatus) => {
    respond(424, JSON.stringify({ error: 'refused', upstreamStatus }));
    await expect(fetchCircularsList(ids)).rejects.toMatchObject({ name: 'UpstreamRefusedError', status: upstreamStatus });
    respond(424, JSON.stringify({ error: 'refused', upstreamStatus }));
    await expect(fetchWeeklyDeals(ids)).rejects.toMatchObject({ name: 'UpstreamRefusedError', status: upstreamStatus });
  });

  it.each([
    [500, 'Internal Server Error'],
    [403, '<html>Cloudflare</html>'],
    [424, JSON.stringify({ error: 'x', upstreamStatus: 500 })],
  ])('keeps %i %s as an ordinary error', async (status, body) => {
    respond(status, body);
    await expect(fetchCircularsList(ids)).rejects.toMatchObject({ name: 'Error' });
  });
});
