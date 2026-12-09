import crypto from 'node:crypto';
import {repeatBuyerDiscountForCount} from './repeat-buyer-discounts.mjs';

const PRODUCTS = {
  basic: {name: 'Клуб «Фабрика заготовок» — Базовый', code: 'b'},
  premium: {name: 'Клуб «Фабрика заготовок» — Расширенный', code: 'p'}
};

function priceCents(value) {
  const input = String(value ?? '').trim().replace(',', '.');
  if (!/^\d+(?:\.\d{1,2})?$/.test(input)) return null;
  const [rubles, kopecks = ''] = input.split('.');
  const result = Number(rubles) * 100 + Number(kopecks.padEnd(2, '0'));
  return Number.isSafeInteger(result) && result > 0 ? result : null;
}

// Active phase: regular. Keep in sync with the sales site's displayed prices.
const CURRENT_PRICES = {premium: 8490, basic: 6990};
const COLLECTION_PRICES = {premium: 5690, basic: 4990};
const FIXED_PRICES = {
  FRIENDSFABRIKA1: {premium: 6790, basic: 5990},
  FABRIKA1R: {premium: 3890, basic: 2890},
  FABRIKA1B: {premium: 4500, basic: 3500},
  FABRIKA2PR: {premium: 1690, basic: 1490},
  FABRIKAB2P: {premium: 2390, basic: 1490}
};
const CHECKOUT_QUOTE_TTL_MS = 10 * 60 * 1000;

export function quotePrice(tariff, promoInput = '', repeatBuyerCount = 0) {
  if (!PRODUCTS[tariff]) throw new Error('Неизвестный тариф');
  if (typeof promoInput !== 'string' || promoInput.length > 100) throw new Error('Некорректный промокод');
  const codes = promoInput.trim().toUpperCase().split(/[\s,;]+/u).filter(Boolean);
  if (codes.length > 2) throw new Error('Можно применить не более двух кодов SKIDKA1C');
  const basePriceRub = CURRENT_PRICES[tariff];
  const repeatBuyerDiscountRub = repeatBuyerDiscountForCount(repeatBuyerCount);
  let priceRub = basePriceRub;
  if (codes.length) {
    if (codes.every(code => code === 'SKIDKA1C')) {
      priceRub = COLLECTION_PRICES[tariff];
    } else if (codes.length === 1 && FIXED_PRICES[codes[0]]) {
      priceRub = FIXED_PRICES[codes[0]][tariff];
    } else {
      throw new Error(codes.some(code => !FIXED_PRICES[code] && code !== 'SKIDKA1C')
        ? 'Промокод не найден' : 'Эти промокоды нельзя суммировать');
    }
  }
  if (!codes.length && repeatBuyerDiscountRub > 0) {
    priceRub = Math.max(0, basePriceRub - repeatBuyerDiscountRub);
  }
  return {
    basePriceRub,
    priceRub,
    discountRub: basePriceRub - priceRub,
    repeatBuyerDiscountRub: codes.length ? 0 : repeatBuyerDiscountRub,
    availableRepeatBuyerDiscountRub: repeatBuyerDiscountRub,
    codes
  };
}

function orderSignature(prefix, key) {
  const version = prefix.startsWith('fz4-') ? 'v4' : prefix.startsWith('fz3-') ? 'v3' : 'v2';
  return crypto.createHmac('sha256', key).update(`club-checkout-${version}:` + prefix).digest('hex').slice(0, 24);
}

function normalizedEmail(value) {
  const email = String(value ?? '').trim().toLowerCase();
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
}

export function normalizeBuyerName(value) {
  if (typeof value !== 'string') return null;
  const name = value.trim().replace(/\s+/gu, ' ');
  return name.length <= 120 &&
    /^[\p{L}][\p{L}\p{M}'’\-]*(?: [\p{L}][\p{L}\p{M}'’\-]*)+$/u.test(name) ? name : null;
}

function emailTag(email, key) {
  return crypto.createHmac('sha256', key).update('club-checkout-email:' + email).digest('hex').slice(0, 16);
}

function timingSafeStringEqual(left, right, encoding = 'utf8') {
  const leftBytes = Buffer.from(left, encoding);
  const rightBytes = Buffer.from(right, encoding);
  return leftBytes.length === rightBytes.length && crypto.timingSafeEqual(leftBytes, rightBytes);
}

export function createCheckoutQuote({
  tariff,
  buyerEmail,
  promoInput = '',
  repeatBuyerCount = 0,
  repeatBuyerHistoryStatus = 'checked'
}, key, now = Date.now()) {
  const email = normalizedEmail(buyerEmail);
  if (!email || !key) throw new Error('A valid email and signing key are required for a checkout quote.');
  if (!['checked', 'unavailable', 'disabled'].includes(repeatBuyerHistoryStatus)) {
    throw new Error('The repeat-buyer history status is invalid.');
  }
  if (repeatBuyerHistoryStatus !== 'checked' && repeatBuyerCount !== 0) {
    throw new Error('An unavailable history lookup cannot grant a repeat-buyer discount.');
  }
  const quote = quotePrice(tariff, promoInput, repeatBuyerCount);
  const claims = {
    version: 2,
    emailTag: emailTag(email, key),
    tariff,
    promo: quote.codes.join(' '),
    repeatBuyerHistoryStatus,
    availableRepeatBuyerDiscountRub: quote.availableRepeatBuyerDiscountRub,
    repeatBuyerDiscountRub: quote.repeatBuyerDiscountRub,
    discountRub: quote.discountRub,
    priceRub: quote.priceRub,
    expiresAt: now + CHECKOUT_QUOTE_TTL_MS
  };
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const signature = crypto.createHmac('sha256', key)
    .update('club-checkout-quote:v2:' + payload).digest('base64url');
  return {
    ...quote,
    repeatBuyerHistoryStatus,
    quoteToken: payload + '.' + signature
  };
}

export function verifyCheckoutQuote(token, {
  tariff,
  buyerEmail,
  promoInput = ''
}, key, now = Date.now()) {
  if (typeof token !== 'string' || token.length > 4096 || !key) return null;
  const [payload, signature, extra] = token.split('.');
  if (!payload || !signature || extra !== undefined ||
      !/^[A-Za-z0-9_-]+$/u.test(payload) || !/^[A-Za-z0-9_-]+$/u.test(signature)) return null;
  const expectedSignature = crypto.createHmac('sha256', key)
    .update('club-checkout-quote:v2:' + payload).digest('base64url');
  if (!timingSafeStringEqual(signature, expectedSignature)) return null;

  let claims;
  try {
    claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  const email = normalizedEmail(buyerEmail);
  if (!email || claims?.version !== 2 || claims.tariff !== tariff ||
      !Number.isSafeInteger(claims.expiresAt) || claims.expiresAt <= now ||
      claims.expiresAt > now + CHECKOUT_QUOTE_TTL_MS ||
      !['checked', 'unavailable', 'disabled'].includes(claims.repeatBuyerHistoryStatus) ||
      ![0, 500, 700, 1100, 2490].includes(claims.availableRepeatBuyerDiscountRub) ||
      !Number.isSafeInteger(claims.repeatBuyerDiscountRub) ||
      !Number.isSafeInteger(claims.discountRub) ||
      (claims.repeatBuyerHistoryStatus !== 'checked' &&
        (claims.availableRepeatBuyerDiscountRub !== 0 || claims.repeatBuyerDiscountRub !== 0)) ||
      typeof claims.emailTag !== 'string' ||
      !timingSafeStringEqual(claims.emailTag, emailTag(email, key))) return null;
  try {
    const baseQuote = quotePrice(tariff, promoInput, 0);
    const hasPromo = baseQuote.codes.length > 0;
    const appliedDiscount = hasPromo ? 0 : claims.availableRepeatBuyerDiscountRub;
    const priceRub = hasPromo ? baseQuote.priceRub : Math.max(0, baseQuote.basePriceRub - appliedDiscount);
    const quote = {
      ...baseQuote,
      priceRub,
      discountRub: baseQuote.basePriceRub - priceRub,
      repeatBuyerDiscountRub: appliedDiscount,
      availableRepeatBuyerDiscountRub: claims.availableRepeatBuyerDiscountRub
    };
    if (claims.promo !== quote.codes.join(' ') || claims.priceRub !== quote.priceRub ||
        claims.repeatBuyerDiscountRub !== quote.repeatBuyerDiscountRub ||
        claims.discountRub !== quote.discountRub) return null;
    return {
      quote,
      repeatBuyerHistoryStatus: claims.repeatBuyerHistoryStatus
    };
  } catch {
    return null;
  }
}

export function premiumPasswordForOrder(orderId, key) {
  if (!/^fz[34]-p-/.test(orderId) || !key) return null;
  return 'Fz-' + crypto.createHmac('sha256', key)
    .update('club-premium-password:' + orderId).digest('base64url').slice(0, 18);
}

export function createCheckout(
  tariff,
  key,
  env = process.env,
  buyerEmail,
  promoInput = '',
  buyerName,
  repeatBuyerCount = 0,
  lockedPriceRub
) {
  const product = PRODUCTS[tariff];
  const priceRub = lockedPriceRub === undefined
    ? product && quotePrice(tariff, promoInput, repeatBuyerCount).priceRub
    : Number.isSafeInteger(lockedPriceRub) && lockedPriceRub > 0 ? lockedPriceRub : null;
  const cents = priceRub && priceRub * 100;
  if (!cents || !key) return null;
  const email = buyerEmail === undefined ? null : normalizedEmail(buyerEmail);
  if (buyerEmail !== undefined && !email) return null;
  const name = buyerName === undefined ? null : normalizeBuyerName(buyerName);
  if (buyerName !== undefined && !name) return null;
  const prefix = email
    ? `fz${name ? '4' : '3'}-${product.code}-${cents}-${emailTag(email, key)}-${crypto.randomBytes(12).toString('hex')}`
    : `fz2-${product.code}-${cents}-${crypto.randomBytes(12).toString('hex')}`;
  const checkout = {
    order_id: `${prefix}-${orderSignature(prefix, key)}`,
    currency: 'rub',
    products: [{name: product.name, price: (cents / 100).toFixed(2), quantity: 1, type: 'service'}]
  };
  if (email) checkout.customer_email = email;
  if (name) checkout.customer_name = name;
  return checkout;
}

export function identifyCheckout(payload, key) {
  // Prodamus calls its own payment ID "order_id"; the merchant's ID is "order_num".
  const orderId = String(payload.order_num || payload.order_id || '');
  if (!orderId.startsWith('fz')) return {kind: 'external'};
  const v4 = /^(fz4-([bp])-([1-9]\d{2,8})-([0-9a-f]{16})-[0-9a-f]{24})-([0-9a-f]{24})$/.exec(orderId);
  const v3 = !v4 && /^(fz3-([bp])-([1-9]\d{2,8})-([0-9a-f]{16})-[0-9a-f]{24})-([0-9a-f]{24})$/.exec(orderId);
  const v2 = !v4 && !v3 && /^(fz2-([bp])-([1-9]\d{2,8})-[0-9a-f]{24})-([0-9a-f]{24})$/.exec(orderId);
  const match = v4 || v3 || v2;
  if (!match || !key) return {kind: 'invalid'};
  const expected = orderSignature(match[1], key);
  const signature = (v4 || v3) ? match[5] : match[4];
  if (!crypto.timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(expected, 'hex'))) return {kind: 'invalid'};
  const email = (v4 || v3) && normalizedEmail(payload.customer_email);
  if ((v4 || v3) && (!email || emailTag(email, key) !== match[4])) return {kind: 'invalid'};
  const tariff = match[2] === 'b' ? 'basic' : 'premium';
  const cents = Number(match[3]);
  const rawProducts = payload.products;
  const products = Array.isArray(rawProducts) ? rawProducts : rawProducts && typeof rawProducts === 'object' ? Object.values(rawProducts) : [];
  if (!Number.isSafeInteger(cents) || products.length !== 1 ||
      String(products[0]?.name ?? '') !== PRODUCTS[tariff].name ||
      priceCents(products[0]?.price) !== cents ||
      String(products[0]?.quantity ?? '') !== '1' ||
      priceCents(payload.sum) !== cents) return {kind: 'invalid'};
  return v4 ? {kind: 'site', tariff, orderId, email, requiresSavedName: true} :
    v3 ? {kind: 'site', tariff, orderId, email} : {kind: 'site', tariff};
}

// Recover only an already issued, email-bound order. Never trust a client price.
export function restoreCheckout(orderId, key, buyerEmail, buyerName) {
  const match = /^(fz[34]-([bp])-([1-9]\d{2,8})-([0-9a-f]{16})-[0-9a-f]{24})-([0-9a-f]{24})$/.exec(String(orderId || ''));
  const email = normalizedEmail(buyerEmail);
  if (!match || !key || !email) return null;
  const expected = orderSignature(match[1], key);
  if (!crypto.timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(match[5], 'hex')) ||
      emailTag(email, key) !== match[4]) return null;
  const tariff = match[2] === 'p' ? 'premium' : 'basic';
  const cents = Number(match[3]);
  const name = tariff === 'premium' ? normalizeBuyerName(buyerName) : null;
  if (!Number.isSafeInteger(cents) || (tariff === 'premium' && !name)) return null;
  return {
    order_id: String(orderId), currency: 'rub',
    products: [{name: PRODUCTS[tariff].name, price: (cents / 100).toFixed(2), quantity: 1, type: 'service'}],
    customer_email: email, ...(name ? {customer_name: name} : {})
  };
}