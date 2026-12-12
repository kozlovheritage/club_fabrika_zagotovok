import crypto from 'node:crypto';
import {repeatBuyerDiscountForCount} from './repeat-buyer-discounts.mjs';
import {MAX_PERSONAL_DISCOUNT_RUB, normalizeWheelCouponValues, wheelCouponDiscountForValues, wheelCouponNameTag} from './wheel-coupon-discounts.mjs';
import {isUpgradePromoHashAllowed, normalizeUpgradePromoCode, upgradePromoCodeHash} from './upgrade-promos.mjs';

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
  FABRIKA2PRR: {premium: 2490},
  B2FABRIKAP: {premium: 3800},
  '1FABRIKARP1C': {premium: 5990}
};
const FIXED_DISCOUNTS = {SBORSKIDKA3X: 1100};
const CHECKOUT_QUOTE_TTL_MS = 10 * 60 * 1000;

export function quotePrice(tariff, promoInput = '', repeatBuyerCount = 0, wheelCouponValues = []) {
  return calculateQuote(
    tariff,
    promoInput,
    repeatBuyerDiscountForCount(repeatBuyerCount, tariff),
    wheelCouponValues
  );
}

function calculateQuote(tariff, promoInput, availableRepeatBuyerDiscountRub, wheelCouponValues = []) {
  if (!PRODUCTS[tariff]) throw new Error('Неизвестный тариф');
  if (typeof promoInput !== 'string' || promoInput.length > 100) throw new Error('Некорректный промокод');
  const codes = promoInput.trim().toUpperCase().split(/[\s,;]+/u).filter(Boolean);
  if (codes.length > 2) throw new Error('Можно применить не более двух кодов SKIDKA1C');
  if (codes.some(code => ['FORCLUBFZ3', 'FZCLUBB1R'].includes(code))) {
    throw new Error('Призовые купоны применяются автоматически по email');
  }
  const basePriceRub = CURRENT_PRICES[tariff];
  const coupons = normalizeWheelCouponValues(wheelCouponValues);
  const wheelCouponDiscountRub = wheelCouponDiscountForValues(coupons);
  if (!Number.isSafeInteger(availableRepeatBuyerDiscountRub) ||
      availableRepeatBuyerDiscountRub < 0 ||
      (tariff === 'premium' && ![0, 500, 700, 1100, 2490].includes(availableRepeatBuyerDiscountRub)) ||
      (tariff === 'basic' && ![0, 500, 1000].includes(availableRepeatBuyerDiscountRub))) {
    throw new Error('Purchase count is outside the supported discount tiers.');
  }
  let promoPriceRub = basePriceRub;
  if (codes.length) {
    if (codes.every(code => code === 'SKIDKA1C')) {
      promoPriceRub = COLLECTION_PRICES[tariff];
    } else if (codes.length === 1 && FIXED_PRICES[codes[0]]) {
      const fixedPrice = FIXED_PRICES[codes[0]][tariff];
      if (!Number.isSafeInteger(fixedPrice)) {
        throw new Error('Этот промокод действует только для расширенного тарифа');
      }
      promoPriceRub = fixedPrice;
    } else if (codes.length === 1 && FIXED_DISCOUNTS[codes[0]]) {
      promoPriceRub = Math.max(1, basePriceRub - FIXED_DISCOUNTS[codes[0]]);
    } else {
      throw new Error(codes.some(code => !FIXED_PRICES[code] && !FIXED_DISCOUNTS[code] && code !== 'SKIDKA1C')
        ? 'Промокод не найден' : 'Эти промокоды нельзя суммировать');
    }
  }
  const manualPromo = codes.length > 0;
  const selectedWheelDiscountRub = manualPromo
    ? 0
    : wheelCouponDiscountRub;
  const repeatBuyerDiscountRub = manualPromo ? 0 : availableRepeatBuyerDiscountRub;
  const combinedDiscountRub = Math.min(
    MAX_PERSONAL_DISCOUNT_RUB,
    selectedWheelDiscountRub + repeatBuyerDiscountRub
  );
  const priceRub = manualPromo
    ? promoPriceRub
    : Math.max(1, basePriceRub - combinedDiscountRub);
  return {
    basePriceRub,
    priceRub,
    discountRub: manualPromo ? basePriceRub - priceRub : combinedDiscountRub,
    repeatBuyerDiscountRub,
    availableRepeatBuyerDiscountRub,
    wheelCouponDiscountRub: selectedWheelDiscountRub,
    wheelCouponValues: selectedWheelDiscountRub ? coupons : [],
    discountSource: manualPromo ? 'promo' :
      selectedWheelDiscountRub && repeatBuyerDiscountRub ? 'combined' :
        selectedWheelDiscountRub ? 'wheel' : repeatBuyerDiscountRub ? 'history' : 'none',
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
  repeatBuyerHistoryStatus = 'checked',
  wheelCouponValues = [],
  wheelCouponHistoryStatus = 'checked',
  reservedOrderId = null,
  upgradePromo = null,
  buyerName
}, key, now = Date.now()) {
  const email = normalizedEmail(buyerEmail);
  if (!email || !key) throw new Error('A valid email and signing key are required for a checkout quote.');
  if (!['checked', 'unavailable', 'disabled'].includes(repeatBuyerHistoryStatus)) {
    throw new Error('The repeat-buyer history status is invalid.');
  }
  if (repeatBuyerHistoryStatus !== 'checked' && repeatBuyerCount !== 0) {
    throw new Error('An unavailable history lookup cannot grant a repeat-buyer discount.');
  }
  if (!['checked', 'unavailable', 'disabled'].includes(wheelCouponHistoryStatus)) {
    throw new Error('The wheel coupon lookup status is invalid.');
  }
  if (wheelCouponHistoryStatus !== 'checked' && wheelCouponValues.length) {
    throw new Error('An unavailable wheel coupon lookup cannot grant a discount.');
  }
  let quote;
  if (upgradePromo !== null) {
    // The checkout route must pass this only after lookupUpgradePromo matched the stored hash.
    const code = normalizeUpgradePromoCode(promoInput);
    const codeHash = upgradePromoCodeHash(promoInput);
    if (
      tariff !== 'premium' ||
      !code ||
      !codeHash ||
      upgradePromo.codeHash !== codeHash ||
      wheelCouponValues.length > 0
    ) throw new Error('Персональный код не подходит для этой покупки');
    quote = {
      basePriceRub: CURRENT_PRICES.premium,
      priceRub: 1500,
      discountRub: CURRENT_PRICES.premium - 1500,
      repeatBuyerDiscountRub: 0,
      availableRepeatBuyerDiscountRub: 0,
      wheelCouponDiscountRub: 0,
      wheelCouponValues: [],
      discountSource: 'promo',
      codes: [code]
    };
  } else {
    quote = calculateQuote(
      tariff,
      promoInput,
      repeatBuyerDiscountForCount(repeatBuyerCount, tariff),
      wheelCouponValues
    );
  }
  const activeReservationOrderId = quote.wheelCouponValues.length ? reservedOrderId : null;
  if (activeReservationOrderId !== null &&
      (typeof activeReservationOrderId !== 'string' || activeReservationOrderId.length > 180 ||
       !/^fz[34]-[bp]-[1-9]\d{2,8}-[0-9a-f]{16}-[0-9a-f]{24}-[0-9a-f]{24}$/u.test(activeReservationOrderId))) {
    throw new Error('The reserved wheel coupon order is invalid.');
  }
  const claims = {
    version: upgradePromo ? 4 : 3,
    emailTag: emailTag(email, key),
    tariff,
    buyerNameTag: wheelCouponNameTag(buyerName, key),
    promo: quote.codes.join(' '),
    repeatBuyerHistoryStatus,
    wheelCouponHistoryStatus,
    availableRepeatBuyerDiscountRub: quote.availableRepeatBuyerDiscountRub,
    repeatBuyerDiscountRub: quote.repeatBuyerDiscountRub,
    wheelCouponValues: quote.wheelCouponValues,
    wheelCouponDiscountRub: quote.wheelCouponDiscountRub,
    reservedOrderId: activeReservationOrderId,
    discountRub: quote.discountRub,
    priceRub: quote.priceRub,
    upgradePromo: upgradePromo ? {codeHash: upgradePromo.codeHash} : null,
    expiresAt: now + CHECKOUT_QUOTE_TTL_MS
  };
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const signature = crypto.createHmac('sha256', key)
    .update(`club-checkout-quote:v${claims.version}:` + payload).digest('base64url');
  return {
    ...quote,
    repeatBuyerHistoryStatus,
    wheelCouponHistoryStatus,
    reservedOrderId: activeReservationOrderId,
    upgradePromo: claims.upgradePromo,
    quoteToken: payload + '.' + signature
  };
}

export function verifyCheckoutQuote(token, {
  tariff,
  buyerEmail,
  promoInput = '',
  buyerName
}, key, now = Date.now()) {
  if (typeof token !== 'string' || token.length > 4096 || !key) return null;
  const [payload, signature, extra] = token.split('.');
  if (!payload || !signature || extra !== undefined ||
      !/^[A-Za-z0-9_-]+$/u.test(payload) || !/^[A-Za-z0-9_-]+$/u.test(signature)) return null;
  let claims;
  try {
    claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (![3, 4].includes(claims?.version)) return null;
  const expectedSignature = crypto.createHmac('sha256', key)
    .update(`club-checkout-quote:v${claims.version}:` + payload).digest('base64url');
  if (!timingSafeStringEqual(signature, expectedSignature)) return null;
  const email = normalizedEmail(buyerEmail);
  if (!email || claims.tariff !== tariff ||
      !Number.isSafeInteger(claims.expiresAt) || claims.expiresAt <= now ||
      claims.expiresAt > now + CHECKOUT_QUOTE_TTL_MS ||
      !['checked', 'unavailable', 'disabled'].includes(claims.repeatBuyerHistoryStatus) ||
      !['checked', 'unavailable', 'disabled'].includes(claims.wheelCouponHistoryStatus) ||
      !Number.isSafeInteger(claims.repeatBuyerDiscountRub) ||
      !Number.isSafeInteger(claims.wheelCouponDiscountRub) ||
      !Number.isSafeInteger(claims.discountRub) ||
      (claims.repeatBuyerHistoryStatus !== 'checked' &&
        claims.availableRepeatBuyerDiscountRub !== 0) ||
      (claims.wheelCouponHistoryStatus !== 'checked' && claims.wheelCouponValues?.length) ||
      claims.buyerNameTag !== wheelCouponNameTag(buyerName, key) ||
      typeof claims.emailTag !== 'string' ||
      !timingSafeStringEqual(claims.emailTag, emailTag(email, key))) return null;
  try {
    if (claims.version === 4) {
      const code = normalizeUpgradePromoCode(promoInput);
      const codeHash = upgradePromoCodeHash(promoInput);
      const upgradePromo = claims.upgradePromo;
      const quote = {
        basePriceRub: CURRENT_PRICES.premium,
        priceRub: 1500,
        discountRub: CURRENT_PRICES.premium - 1500,
        repeatBuyerDiscountRub: 0,
        availableRepeatBuyerDiscountRub: 0,
        wheelCouponDiscountRub: 0,
        wheelCouponValues: [],
        discountSource: 'promo',
        codes: code ? [code] : []
      };
      if (
        !code ||
        !codeHash ||
        tariff !== 'premium' ||
        !upgradePromo ||
        upgradePromo.codeHash !== codeHash ||
        !isUpgradePromoHashAllowed(upgradePromo.codeHash) ||
        !upgradePromoCodeHash(promoInput) ||
        claims.promo !== code ||
        claims.repeatBuyerHistoryStatus !== 'disabled' ||
        claims.wheelCouponHistoryStatus !== 'disabled' ||
        claims.availableRepeatBuyerDiscountRub !== 0 ||
        claims.repeatBuyerDiscountRub !== 0 ||
        claims.wheelCouponDiscountRub !== 0 ||
        claims.wheelCouponValues.length !== 0 ||
        claims.reservedOrderId !== null ||
        claims.discountRub !== quote.discountRub ||
        claims.priceRub !== quote.priceRub
      ) return null;
      return {
        quote,
        repeatBuyerHistoryStatus: claims.repeatBuyerHistoryStatus,
        wheelCouponHistoryStatus: claims.wheelCouponHistoryStatus,
        reservedOrderId: null,
        upgradePromo: {
          codeHash: upgradePromo.codeHash
        }
      };
    }
    const coupons = normalizeWheelCouponValues(claims.wheelCouponValues);
    const quote = calculateQuote(
      tariff,
      promoInput,
      claims.availableRepeatBuyerDiscountRub,
      coupons
    );
    if (claims.promo !== quote.codes.join(' ') ||
        claims.wheelCouponDiscountRub !== quote.wheelCouponDiscountRub ||
        JSON.stringify(claims.wheelCouponValues) !== JSON.stringify(quote.wheelCouponValues) ||
        claims.priceRub !== quote.priceRub ||
        claims.repeatBuyerDiscountRub !== quote.repeatBuyerDiscountRub ||
        claims.discountRub !== quote.discountRub ||
        (quote.wheelCouponValues.length === 0 && claims.reservedOrderId !== null)) return null;
    if (claims.reservedOrderId !== null &&
        (typeof claims.reservedOrderId !== 'string' ||
         !/^fz[34]-[bp]-[1-9]\d{2,8}-[0-9a-f]{16}-[0-9a-f]{24}-[0-9a-f]{24}$/u.test(claims.reservedOrderId))) return null;
    return {
      quote,
      repeatBuyerHistoryStatus: claims.repeatBuyerHistoryStatus,
      wheelCouponHistoryStatus: claims.wheelCouponHistoryStatus,
      reservedOrderId: claims.reservedOrderId,
      upgradePromo: null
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
  const invalid = reason => ({kind: 'invalid', reason});
  const orderId = String(payload.order_num || payload.order_id || '');
  if (!orderId.startsWith('fz')) return {kind: 'external'};
  const v4 = /^(fz4-([bp])-([1-9]\d{2,8})-([0-9a-f]{16})-[0-9a-f]{24})-([0-9a-f]{24})$/.exec(orderId);
  const v3 = !v4 && /^(fz3-([bp])-([1-9]\d{2,8})-([0-9a-f]{16})-[0-9a-f]{24})-([0-9a-f]{24})$/.exec(orderId);
  const v2 = !v4 && !v3 && /^(fz2-([bp])-([1-9]\d{2,8})-[0-9a-f]{24})-([0-9a-f]{24})$/.exec(orderId);
  const match = v4 || v3 || v2;
  if (!match || !key) return invalid('order_reference');
  const expected = orderSignature(match[1], key);
  const signature = (v4 || v3) ? match[5] : match[4];
  if (!crypto.timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(expected, 'hex'))) return invalid('order_signature');
  const email = (v4 || v3) && normalizedEmail(payload.customer_email);
  if ((v4 || v3) && (!email || emailTag(email, key) !== match[4])) return invalid('email_binding');
  const tariff = match[2] === 'b' ? 'basic' : 'premium';
  const cents = Number(match[3]);
  const rawProducts = payload.products;
  const products = Array.isArray(rawProducts) ? rawProducts : rawProducts && typeof rawProducts === 'object' ? Object.values(rawProducts) : [];
  if (!Number.isSafeInteger(cents) || products.length !== 1) return invalid('product_count');
  // Product labels can vary across Prodamus acquiring methods. The signed
  // merchant order fixes tariff and price; validate quantity and exact total,
  // then fulfill from the server's saved order rather than provider copy.
  if (priceCents(products[0]?.price) !== cents ||
      String(products[0]?.quantity ?? '') !== '1') return invalid('product_amount');
  if (priceCents(payload.sum) !== cents) return invalid('payment_total');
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