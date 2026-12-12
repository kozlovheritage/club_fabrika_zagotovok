import assert from 'node:assert/strict';
import test from 'node:test';
import {createCheckout, createCheckoutQuote, identifyCheckout, premiumPasswordForOrder, quotePrice, normalizeBuyerName, restoreCheckout, verifyCheckoutQuote} from './checkout.mjs';
import {upgradePromoCodeHash} from './upgrade-promos.mjs';

const key = 'test-key-for-authenticated-order-identifiers';
const env = {BASIC_PRICE_RUB: '5900', PREMIUM_PRICE_RUB: '6800'};

test('each promotion has the agreed standalone price; only SKIDKA1C can repeat', () => {
  const prices = [
    ['', 8490, 6990],
    ['FRIENDSFABRIKA1', 6790, 5990],
    ['SKIDKA1C', 5690, 4990],
    ['SKIDKA1C SKIDKA1C', 5690, 4990]
  ];
  for (const [code, premium, basic] of prices) {
    assert.equal(quotePrice('premium', code).priceRub, premium, code + ' premium');
    assert.equal(quotePrice('basic', code).priceRub, basic, code + ' basic');
    for (const [tariff, expected] of [['premium', premium], ['basic', basic]]) {
      const order = createCheckout(tariff, key, env, 'buyer@example.org', code);
      assert.equal(order.products[0].price, expected.toFixed(2));
      assert.equal(identifyCheckout({
        order_num: order.order_id, customer_email: order.customer_email,
        products: order.products, sum: order.products[0].price
      }, key).kind, 'site');
    }
  }
  for (const input of ['CLUBB3 SKIDKA1C', 'FABRIKA1B FABRIKA2Pr', 'FABRIKA1R', 'FABRIKA1B', 'FABRIKA2Pr', 'FABRIKAB2P', 'SKIDKA1C SKIDKA1C SKIDKA1C', 'CLUBB3 CLUBB3', 'UNKNOWN']) {
    assert.throws(() => quotePrice('basic', input), /промокод|суммировать|кодов/i, input);
  }
});

test('friends promotion normalizes input, cannot stack, and preserves signed order identity', () => {
  for (const tariff of ['basic', 'premium']) {
    const expected = tariff === 'premium' ? 6790 : 5990;
    for (const input of ['FRIENDSFABRIKA1', 'friendsfabrika1', '  FriendsFabrika1  ']) {
      assert.equal(quotePrice(tariff, input).priceRub, expected);
      const order = createCheckout(tariff, key, env, 'buyer@example.org', input, 'Анна Петрова');
      const restored = restoreCheckout(order.order_id, key, order.customer_email, order.customer_name);
      assert.equal(restored.products[0].price, expected.toFixed(2));
      assert.equal(identifyCheckout({
        order_num: order.order_id, customer_email: order.customer_email,
        products: order.products, sum: order.products[0].price
      }, key).kind, 'site');
    }
    for (const input of ['FRIENDSFABRIKA1 FRIENDSFABRIKA1', 'FRIENDSFABRIKA1 SKIDKA1C', 'B2FABRIKAP FRIENDSFABRIKA1']) {
      assert.throws(() => quotePrice(tariff, input), /суммировать/i);
    }
  }
});

test('retired CLUBB3 cannot quote a price or create a new checkout for either tariff', () => {
  for (const tariff of ['basic', 'premium']) {
    for (const input of ['CLUBB3', 'clubb3', '  CLUBB3  ', 'CLUBB3 SKIDKA1C', 'FABRIKA1R,CLUBB3',
      'FABRIKA1R', 'FABRIKA1B', 'FABRIKA2Pr', 'FABRIKAB2P']) {
      assert.throws(() => quotePrice(tariff, input), /Промокод не найден/, input);
      assert.throws(() => createCheckout(tariff, key, env, 'buyer@example.org', input), /Промокод не найден/, input);
    }
  }
});

test('collection code normalizes input and keeps one fixed price without extra repeated discount', () => {
  for (const [tariff, first, second] of [['premium', 2800, 2800], ['basic', 2000, 2000]]) {
    assert.equal(quotePrice(tariff, '  skidka1c  ').discountRub, first);
    for (const input of ['skidka1c SKIDKA1C', 'SKIDKA1C,skidka1c', 'SKIDKA1C;SKIDKA1C']) {
      assert.equal(quotePrice(tariff, input).discountRub, second);
    }
    for (const input of ['SKIDKA1C B2FABRIKAP', 'FABRIKA2PRR SKIDKA1C', 'SKIDKA1C SKIDKA1C SKIDKA1C']) {
      assert.throws(() => quotePrice(tariff, input));
    }
  }
});

test('repeat-buyer discounts subtract from the selected tariff and stay standalone from promo codes', () => {
  const expected = {
    premium: [7990, 7790, 7390, 6000],
    basic: [6490, 6490, 5990, 5990]
  };
  for (const tariff of ['premium', 'basic']) {
    for (let count = 1; count <= 4; count += 1) {
      const price = expected[tariff][count - 1];
      assert.equal(quotePrice(tariff, '', count).priceRub, price);
      const historyDiscount = tariff === 'premium'
        ? [500, 700, 1100, 2490][count - 1]
        : [500, 500, 1000, 1000][count - 1];
      assert.equal(quotePrice(tariff, '', count).repeatBuyerDiscountRub, historyDiscount);
      const promoQuote = quotePrice(tariff, 'SKIDKA1C', count);
      assert.equal(promoQuote.priceRub, tariff === 'premium' ? 5690 : 4990);
      assert.equal(promoQuote.repeatBuyerDiscountRub, 0);
      assert.equal(promoQuote.availableRepeatBuyerDiscountRub, historyDiscount);
      assert.throws(
        () => quotePrice(tariff, 'NO_SUCH_CODE', count),
        /Промокод не найден/u
      );
      const order = createCheckout(
        tariff, key, env, 'buyer@example.org', '',
        tariff === 'premium' ? 'Анна Петрова' : undefined,
        count
      );
      assert.equal(order.products[0].price, price.toFixed(2));
      assert.equal(identifyCheckout({
        order_num: order.order_id,
        customer_email: order.customer_email,
        products: order.products,
        sum: order.products[0].price
      }, key).kind, 'site');
    }
  }
});

test('one wheel coupon stacks with purchase history on either tariff, but not a manual promo', () => {
  const premium = quotePrice('premium', '', 4, [2000]);
  assert.equal(premium.basePriceRub, 8490);
  assert.equal(premium.priceRub, 4000);
  assert.equal(premium.wheelCouponDiscountRub, 2000);
  assert.equal(premium.repeatBuyerDiscountRub, 2490);
  assert.equal(premium.discountRub, 4490);
  assert.equal(premium.discountSource, 'combined');
  assert.deepEqual(premium.wheelCouponValues, [2000]);

  const basic = quotePrice('basic', '', 4, [1000]);
  assert.equal(basic.basePriceRub, 6990);
  assert.equal(basic.priceRub, 4990);
  assert.equal(basic.wheelCouponDiscountRub, 1000);
  assert.equal(basic.repeatBuyerDiscountRub, 1000);
  assert.equal(basic.discountRub, 2000);
  assert.equal(basic.discountSource, 'combined');

  const historyOnly = quotePrice('premium', '', 4);
  assert.equal(historyOnly.priceRub, 6000);
  assert.equal(historyOnly.repeatBuyerDiscountRub, 2490);

  const manualPromo = quotePrice('premium', 'B2FABRIKAP', 4, [2000]);
  assert.equal(manualPromo.priceRub, 3800);
  assert.equal(manualPromo.discountSource, 'promo');
  assert.equal(manualPromo.wheelCouponDiscountRub, 0);
  assert.equal(manualPromo.repeatBuyerDiscountRub, 0);
  assert.deepEqual(manualPromo.wheelCouponValues, []);
  assert.throws(() => quotePrice('basic', 'FORCLUBFZ3'));
  assert.throws(() => quotePrice('basic', 'FZCLUBB1R'));
  assert.throws(() => quotePrice('basic', '', 0, [1000, 2000]));
});

test('signed quote locks wheel coupon values, history comparison, and a reserved retry order', () => {
  const now = 1_800_000_000_000;
  const checkout = createCheckout(
    'premium', key, env, 'buyer@example.org', '', 'Анна Петрова', 0, 5790
  );
  const quote = createCheckoutQuote({
    tariff: 'premium',
    buyerEmail: 'Buyer@Example.org',
    buyerName: 'Анна Петрова',
    repeatBuyerCount: 2,
    wheelCouponValues: [2000],
    reservedOrderId: checkout.order_id
  }, key, now);
  assert.equal(quote.priceRub, 5790);
  assert.equal(quote.wheelCouponDiscountRub, 2000);
  assert.equal(quote.repeatBuyerDiscountRub, 700);
  assert.equal(quote.discountRub, 2700);
  assert.equal(quote.discountSource, 'combined');
  assert.equal(quote.availableRepeatBuyerDiscountRub, 700);
  const verified = verifyCheckoutQuote(quote.quoteToken, {
    tariff: 'premium', buyerEmail: 'buyer@example.org', buyerName: 'Анна Петрова', promoInput: ''
  }, key, now + 1000);
  assert.equal(verified.quote.priceRub, 5790);
  assert.deepEqual(verified.quote.wheelCouponValues, [2000]);
  assert.equal(verified.reservedOrderId, checkout.order_id);

  assert.equal(verifyCheckoutQuote(quote.quoteToken, {
    tariff: 'premium', buyerEmail: 'buyer@example.org', promoInput: 'FABRIKA1R'
  }, key, now + 1000), null);
  assert.equal(verifyCheckoutQuote(quote.quoteToken, {
    tariff: 'premium', buyerEmail: 'buyer@example.org', buyerName: 'Мария Петрова', promoInput: ''
  }, key, now + 1000), null);
  assert.equal(quote.quoteToken.includes('Анна'), false);
});

test('validated upgrade quotes lock the premium purchase at 1500 RUB with no stacking', () => {
  const promo='FZUP-0123456789ABCDEF01234567';
  const codeHash=upgradePromoCodeHash(promo);
  const quote=createCheckoutQuote({
    tariff:'premium',
    buyerEmail:'buyer@example.org',
    promoInput:promo,
    repeatBuyerHistoryStatus:'disabled',
    wheelCouponHistoryStatus:'disabled',
    upgradePromo:{codeHash}
  },key);
  assert.equal(quote.priceRub,1500);
  assert.equal(quote.repeatBuyerDiscountRub,0);
  assert.equal(quote.wheelCouponDiscountRub,0);
  assert.deepEqual(quote.wheelCouponValues,[]);
  assert.equal(verifyCheckoutQuote(quote.quoteToken,{
    tariff:'premium',buyerEmail:'buyer@example.org',promoInput:promo
  },key),null,'a well-formed but unregistered code cannot verify');
  assert.throws(()=>quotePrice('premium',promo),/Промокод не найден/u);
  assert.throws(()=>createCheckoutQuote({
    tariff:'basic',buyerEmail:'buyer@example.org',promoInput:promo,
    upgradePromo:{codeHash}
  },key));
  const checkout=createCheckout('premium',key,env,'buyer@example.org',promo,'Анна Петрова',0,quote.priceRub);
  assert.equal(checkout.products[0].price,'1500.00');
  assert.equal(identifyCheckout({
    order_num:checkout.order_id,customer_email:checkout.customer_email,
    products:checkout.products,sum:'1500.00'
  },key).kind,'site');
});

test('signed checkout quote locks the displayed price to its email, tariff, promo and expiry', () => {
  const now = 1_800_000_000_000;
  const quote = createCheckoutQuote({
    tariff: 'premium',
    buyerEmail: 'Buyer@Example.org',
    repeatBuyerCount: 3,
    repeatBuyerHistoryStatus: 'checked'
  }, key, now);
  assert.equal(quote.priceRub, 7390);
  assert.equal(quote.repeatBuyerDiscountRub, 1100);
  assert.equal(quote.quoteToken.includes('buyer@example.org'), false);
  const tokenClaims = JSON.parse(Buffer.from(quote.quoteToken.split('.')[0], 'base64url').toString('utf8'));
  assert.equal(Object.hasOwn(tokenClaims, 'repeatBuyerCount'), false);
  assert.equal(tokenClaims.availableRepeatBuyerDiscountRub, 1100);

  const valid = verifyCheckoutQuote(quote.quoteToken, {
    tariff: 'premium',
    buyerEmail: 'buyer@example.org',
    promoInput: ''
  }, key, now + 1000);
  assert.equal(valid.repeatBuyerHistoryStatus, 'checked');
  assert.equal(valid.quote.priceRub, 7390);
  const order = createCheckout('premium', key, env, 'buyer@example.org', '', 'Анна Петрова', 0, valid.quote.priceRub);
  assert.equal(order.products[0].price, '7390.00');

  assert.equal(verifyCheckoutQuote(quote.quoteToken, {
    tariff: 'basic', buyerEmail: 'buyer@example.org', promoInput: ''
  }, key, now + 1000), null);
  assert.equal(verifyCheckoutQuote(quote.quoteToken, {
    tariff: 'premium', buyerEmail: 'other@example.org', promoInput: ''
  }, key, now + 1000), null);
  assert.equal(verifyCheckoutQuote(quote.quoteToken, {
    tariff: 'premium', buyerEmail: 'buyer@example.org', promoInput: 'SKIDKA1C'
  }, key, now + 1000), null);
  assert.equal(verifyCheckoutQuote(quote.quoteToken, {
    tariff: 'premium', buyerEmail: 'buyer@example.org', promoInput: ''
  }, key, now + 10 * 60 * 1000), null);
  const tampered = quote.quoteToken.slice(0, -1) + (quote.quoteToken.endsWith('A') ? 'B' : 'A');
  assert.equal(verifyCheckoutQuote(tampered, {
    tariff: 'premium', buyerEmail: 'buyer@example.org', promoInput: ''
  }, key, now + 1000), null);
});

test('unavailable purchase history signs a no-history price instead of blocking checkout', () => {
  const now = 1_800_000_000_000;
  const quote = createCheckoutQuote({
    tariff: 'basic',
    buyerEmail: 'buyer@example.org',
    repeatBuyerCount: 0,
    repeatBuyerHistoryStatus: 'unavailable'
  }, key, now);
  assert.equal(quote.priceRub, 6990);
  assert.equal(quote.repeatBuyerDiscountRub, 0);
  const valid = verifyCheckoutQuote(quote.quoteToken, {
    tariff: 'basic', buyerEmail: 'buyer@example.org', promoInput: ''
  }, key, now + 1000);
  assert.equal(valid.repeatBuyerHistoryStatus, 'unavailable');
  assert.equal(valid.quote.priceRub, 6990);

  const promo = createCheckoutQuote({
    tariff: 'premium',
    buyerEmail: 'buyer@example.org',
    promoInput: 'SKIDKA1C',
    repeatBuyerHistoryStatus: 'unavailable'
  }, key, now);
  assert.equal(promo.priceRub, 5690);
  assert.equal(verifyCheckoutQuote(promo.quoteToken, {
    tariff: 'premium', buyerEmail: 'buyer@example.org', promoInput: 'SKIDKA1C'
  }, key, now + 1000).quote.priceRub, 5690);
  assert.throws(() => createCheckoutQuote({
    tariff: 'basic', buyerEmail: 'buyer@example.org',
    repeatBuyerCount: 1, repeatBuyerHistoryStatus: 'unavailable'
  }, key, now));
});

for (const tariff of ['basic', 'premium']) {
  test(`${tariff}: signed paid order validates amount without trusting provider product copy`, () => {
    const order = createCheckout(tariff, key, env);
    assert.ok(order);
    const notification = {order_id: '300155', order_num: order.order_id, products: order.products, sum: order.products[0].price};
    assert.deepEqual(identifyCheckout(notification, key), {kind: 'site', tariff});
    assert.deepEqual(identifyCheckout(notification, key, {BASIC_PRICE_RUB: '9900', PREMIUM_PRICE_RUB: '9900'}), {kind: 'site', tariff});
    assert.equal(identifyCheckout({...notification, sum: '1.00'}, key, env).kind, 'invalid');
    assert.equal(identifyCheckout({...notification, products: [{...order.products[0], name: 'Other'}]}, key, env).kind, 'site');
    assert.equal(identifyCheckout({...notification, products: [{...order.products[0], price: '1.00'}]}, key, env).kind, 'invalid');
    assert.equal(identifyCheckout({...notification, order_num: order.order_id.slice(0, -1) + (order.order_id.endsWith('0') ? '1' : '0')}, key, env).kind, 'invalid');
  });
}

test('other Prodamus orders stay outside the site checkout flow', () => {
  assert.deepEqual(identifyCheckout({order_id: 'chatbot-order'}, key, env), {kind: 'external'});
  assert.equal(createCheckout('premium', '', {}), null);
});

for (const tariff of ['basic', 'premium']) {
  test(`${tariff}: email-bound Prodamus order keeps tariff, price and recipient together`, () => {
    const order = createCheckout(tariff, key, env, 'Buyer@Example.org');
    assert.equal(order.customer_email, 'buyer@example.org');
    const paid = {
      order_id: 'prodamus-1942', order_num: order.order_id,
      customer_email: order.customer_email, products: order.products, sum: order.products[0].price
    };
    assert.deepEqual(identifyCheckout(paid, key), {
      kind: 'site', tariff, orderId: order.order_id, email: order.customer_email
    });
    assert.equal(identifyCheckout({...paid, customer_email: 'other@example.org'}, key).kind, 'invalid');
    assert.equal(identifyCheckout({...paid, sum: '1.00'}, key).kind, 'invalid');
    assert.equal(identifyCheckout({...paid, products: [{...order.products[0], name: 'Other'}]}, key).kind, 'site');
    assert.equal(identifyCheckout({...paid, order_num: order.order_id.slice(0, -1) + (order.order_id.endsWith('0') ? '1' : '0')}, key).kind, 'invalid');
  });
}

test('each premium order has a stable, different password, unavailable for basic', () => {
  const first = createCheckout('premium', key, env, 'buyer@example.org');
  const second = createCheckout('premium', key, env, 'buyer@example.org');
  assert.match(premiumPasswordForOrder(first.order_id, key), /^Fz-[A-Za-z0-9_-]{18}$/);
  assert.equal(premiumPasswordForOrder(first.order_id, key), premiumPasswordForOrder(first.order_id, key));
  assert.notEqual(premiumPasswordForOrder(first.order_id, key), premiumPasswordForOrder(second.order_id, key));
  assert.equal(premiumPasswordForOrder(createCheckout('basic', key, env, 'buyer@example.org').order_id, key), null);
  assert.equal(createCheckout('premium', key, env, 'not-an-email'), null);
});

test('buyer name must contain given name and surname', () => {
  assert.equal(normalizeBuyerName('  Анна   Петрова  '), 'Анна Петрова');
  assert.equal(normalizeBuyerName('Мария Анна Иванова-Петрова'), 'Мария Анна Иванова-Петрова');
  for (const value of ['', 'Анна', 'Анна 5', '<b>Анна Петрова</b>', 'X'.repeat(121) + ' Иванова', null]) {
    assert.equal(normalizeBuyerName(value), null);
  }
});

for (const tariff of ['basic', 'premium']) {
  test(`${tariff}: a named order retains verified price/email and requires the saved name`, () => {
    const order = createCheckout(tariff, key, env, 'Buyer@Example.org', 'SKIDKA1C', '  Анна   Петрова ');
    assert.match(order.order_id, /^fz4-/);
    assert.equal(order.customer_name, 'Анна Петрова');
    assert.equal(order.customer_email, 'buyer@example.org');
    const paid = {
      order_num: order.order_id, customer_email: order.customer_email,
      customer_name: 'Чужое Имя', products: order.products, sum: order.products[0].price
    };
    assert.deepEqual(identifyCheckout(paid, key), {
      kind: 'site', tariff, orderId: order.order_id, email: 'buyer@example.org', requiresSavedName: true
    });
    assert.equal(identifyCheckout({...paid, sum: '1.00'}, key).kind, 'invalid');
    assert.equal(identifyCheckout({...paid, customer_email: 'other@example.org'}, key).kind, 'invalid');
    assert.equal(createCheckout(tariff, key, env, 'buyer@example.org', '', 'Анна'), null);
    if (tariff === 'premium') assert.match(premiumPasswordForOrder(order.order_id, key), /^Fz-[A-Za-z0-9_-]{18}$/);
  });
}

test('premium-only fixed promo codes FABRIKA2PRr and B2fabrikap apply only to premium and stay standalone', () => {
  const first = quotePrice('premium', 'FABRIKA2PRr', 4, [2000]);
  assert.equal(first.priceRub, 2490);
  assert.equal(first.discountSource, 'promo');
  assert.equal(first.wheelCouponDiscountRub, 0);
  assert.equal(first.repeatBuyerDiscountRub, 0);

  const second = quotePrice('premium', 'B2fabrikap', 4, [2000]);
  assert.equal(second.priceRub, 3800);
  assert.equal(second.discountSource, 'promo');
  assert.equal(second.wheelCouponDiscountRub, 0);
  assert.equal(second.repeatBuyerDiscountRub, 0);

  assert.throws(() => quotePrice('basic', 'FABRIKA2PRr'), /только для расширенного тарифа/);
  assert.throws(() => quotePrice('basic', 'B2fabrikap'), /только для расширенного тарифа/);
  assert.throws(() => quotePrice('premium', 'FABRIKA2PRr SKIDKA1C'), /нельзя суммировать/);
  assert.throws(() => quotePrice('premium', 'B2fabrikap FABRIKA2PRr'), /нельзя суммировать/);
});

test('active sale codes apply the exact price and 1,100 ₽ off both tariffs', () => {
  for (const input of ['1fabrikarp1c', '  1FABRIKARP1C  ']) {
    const quote = quotePrice('premium', input, 4, [2000]);
    assert.equal(quote.basePriceRub, 8490);
    assert.equal(quote.priceRub, 5990);
    assert.equal(quote.discountRub, 2500);
    assert.equal(quote.discountSource, 'promo');
    assert.equal(quote.repeatBuyerDiscountRub, 0);
    assert.equal(quote.wheelCouponDiscountRub, 0);
    assert.throws(() => quotePrice('basic', input), /только для расширенного тарифа/);
  }

  for (const [tariff, basePrice, expectedPrice] of [
    ['premium', 8490, 7390],
    ['basic', 6990, 5890]
  ]) {
    const quote = quotePrice(tariff, 'SborSkidka3x', 4, [2000]);
    assert.equal(quote.basePriceRub, basePrice);
    assert.equal(quote.priceRub, expectedPrice);
    assert.equal(quote.discountRub, 1100);
    assert.equal(quote.discountSource, 'promo');
    assert.equal(quote.repeatBuyerDiscountRub, 0);
    assert.equal(quote.wheelCouponDiscountRub, 0);
    assert.throws(() => quotePrice(tariff, 'SborSkidka3x SKIDKA1C'), /нельзя суммировать/);
  }
});

test('active sale promo prices remain locked in signed quotes and checkout orders', () => {
  const now = 1_800_000_000_000;
  for (const [tariff, code, price] of [
    ['premium', '1fabrikarp1c', 5990],
    ['premium', 'SborSkidka3x', 7390],
    ['basic', 'SborSkidka3x', 5890]
  ]) {
    const quote = createCheckoutQuote({
      tariff,
      buyerEmail: 'Buyer@example.org',
      promoInput: code,
      repeatBuyerCount: 4,
      wheelCouponValues: [2000]
    }, key, now);
    assert.equal(quote.priceRub, price);
    assert.equal(quote.repeatBuyerDiscountRub, 0);
    assert.equal(quote.wheelCouponDiscountRub, 0);

    const verified = verifyCheckoutQuote(quote.quoteToken, {
      tariff,
      buyerEmail: 'buyer@example.org',
      promoInput: code
    }, key, now + 1000);
    assert.equal(verified.quote.priceRub, price);

    const order = createCheckout(
      tariff, key, env, 'buyer@example.org', code,
      tariff === 'premium' ? 'Анна Петрова' : undefined,
      0, verified.quote.priceRub
    );
    assert.equal(order.products[0].price, price.toFixed(2));
  }
});