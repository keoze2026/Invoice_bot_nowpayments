import 'dotenv/config';
import { randomBytes } from 'crypto';
import { Agent } from 'https';
import { Context, Telegraf } from 'telegraf';
import { NowPaymentsClient, NowPaymentsError, NowPaymentsInvoice } from './nowpayments';

const {
  TELEGRAM_BOT_TOKEN,
  TELEGRAM_ADMIN_IDS = '',
  NOWPAYMENTS_API_KEY,
  NOWPAYMENTS_CURRENCY = 'usdttrc20',
  NOWPAYMENTS_CURRENCY_DISPLAY,
  NOWPAYMENTS_PRICE_CURRENCY = 'usd',
  NOWPAYMENTS_DEFAULT_DESCRIPTION = 'New Invoice',
  NOWPAYMENTS_API_URL = 'https://api.nowpayments.io/v1',
  NOWPAYMENTS_IPN_CALLBACK_URL,
  NOWPAYMENTS_SUCCESS_URL,
  RATE_LIMIT_MAX: RATE_LIMIT_MAX_ENV,
  RATE_LIMIT_WINDOW_SECONDS: RATE_LIMIT_WINDOW_SECONDS_ENV,
  INTENT_TTL_MINUTES: INTENT_TTL_MINUTES_ENV,
} = process.env;

/** Reads a positive-number env var, falling back to `fallback` when unset/invalid. */
function envNumber(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

const adminIds = new Set(
  TELEGRAM_ADMIN_IDS.split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map(Number)
    .filter((n) => Number.isInteger(n) && n > 0),
);

if (!TELEGRAM_BOT_TOKEN) throw new Error('TELEGRAM_BOT_TOKEN is required');
if (!NOWPAYMENTS_API_KEY) throw new Error('NOWPAYMENTS_API_KEY is required');

const priceCurrency = NOWPAYMENTS_PRICE_CURRENCY.trim().toLowerCase() || 'usd';

const currencies = NOWPAYMENTS_CURRENCY.split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);
if (currencies.length === 0) throw new Error('NOWPAYMENTS_CURRENCY must list at least one code');

// Friendly labels for the crypto tickers NOWPayments uses as pay currencies.
const CURRENCY_LABELS: Record<string, string> = {
  usdttrc20: 'USDT (TRC-20)',
  usdterc20: 'USDT (ERC-20)',
  usdtbsc: 'USDT (BEP-20)',
  usdtsol: 'USDT (Solana)',
  usdcerc20: 'USDC (ERC-20)',
  usdcbsc: 'USDC (BEP-20)',
  usdcsol: 'USDC (Solana)',
  btc: 'Bitcoin',
  eth: 'Ethereum',
  ltc: 'Litecoin',
  sol: 'Solana',
  trx: 'TRON',
  ton: 'Toncoin',
  xrp: 'XRP',
  doge: 'Dogecoin',
  bnbbsc: 'BNB (BEP-20)',
};

function currencyLabel(code: string): string {
  if (currencies.length === 1 && NOWPAYMENTS_CURRENCY_DISPLAY) return NOWPAYMENTS_CURRENCY_DISPLAY;
  return CURRENCY_LABELS[code] ?? code.toUpperCase();
}

const nowpayments = new NowPaymentsClient(NOWPAYMENTS_API_KEY, NOWPAYMENTS_API_URL);

// Reuse connections to the Telegram Bot API so we skip the TLS handshake on
// every getUpdates/sendMessage/editMessageText call.
const telegramAgent = new Agent({ keepAlive: true, keepAliveMsecs: 30_000, maxSockets: 64 });
const bot = new Telegraf(TELEGRAM_BOT_TOKEN, { telegram: { agent: telegramAgent } });

// ── Rate Limiting ───────────────────────────────────────────
const RATE_LIMIT_MAX = envNumber(RATE_LIMIT_MAX_ENV, 20);                     // max requests allowed
const RATE_LIMIT_WINDOW_MS = envNumber(RATE_LIMIT_WINDOW_SECONDS_ENV, 60) * 1000; // per window

interface RateEntry {
  count: number;
  windowStart: number;
}
const rateLimitMap = new Map<number, RateEntry>();

function isRateLimited(userId: number): boolean {
  const now = Date.now();
  const entry = rateLimitMap.get(userId);

  if (!entry || now - entry.windowStart > RATE_LIMIT_WINDOW_MS) {
    // First request or window has expired → reset
    rateLimitMap.set(userId, { count: 1, windowStart: now });
    return false;
  }

  if (entry.count >= RATE_LIMIT_MAX) return true;

  entry.count++;
  return false;
}

// Clean up old entries every 5 minutes to prevent memory leaks
setInterval(() => {
  const now = Date.now();
  for (const [id, entry] of rateLimitMap) {
    if (now - entry.windowStart > RATE_LIMIT_WINDOW_MS) {
      rateLimitMap.delete(id);
    }
  }
}, 5 * 60_000).unref();
// ── End Rate Limiting ───────────────────────────────────────

let isPaused = false;
const isAdmin = (userId?: number) => !!userId && adminIds.has(userId);

interface PendingIntent {
  userId: number;
  amount: number;
  description: string;
  displayDescription: string;
  createdAt: number;
}
const pendingIntents = new Map<string, PendingIntent>();
const INTENT_TTL_MS = envNumber(INTENT_TTL_MINUTES_ENV, 10) * 60 * 1000;

function newIntent(
  userId: number,
  amount: number,
  description: string,
  displayDescription: string,
): string {
  const id = randomBytes(6).toString('hex');
  pendingIntents.set(id, {
    userId,
    amount,
    description,
    displayDescription,
    createdAt: Date.now(),
  });
  return id;
}

function takeIntent(id: string, userId: number): PendingIntent | null {
  const intent = pendingIntents.get(id);
  if (!intent) return null;
  if (intent.userId !== userId) return null;
  if (Date.now() - intent.createdAt > INTENT_TTL_MS) {
    pendingIntents.delete(id);
    return null;
  }
  pendingIntents.delete(id);
  return intent;
}

setInterval(() => {
  const cutoff = Date.now() - INTENT_TTL_MS;
  for (const [id, intent] of pendingIntents) {
    if (intent.createdAt < cutoff) pendingIntents.delete(id);
  }
}, 60_000).unref();

const methodsList = currencies.map(currencyLabel).join(', ');
const WELCOME_MESSAGE = [
  `<b>Welcome${'${name}' /* placeholder, replaced per-user */}</b>`,
  '',
  `I generate crypto payment links — no login required. Accepted methods: ${'${methods}'}.`,
  '',
  '<b>How to use</b>',
  '<code>/pay &lt;amount&gt; [description]</code>',
  '',
  '<b>Examples</b>',
  '<code>/pay 10</code>',
  '<code>/pay 25.5 Pro plan upgrade</code>',
  '',
  'Type /help any time to see this again.',
].join('\n');

function renderWelcome(firstName?: string): string {
  const name = firstName ? `, ${escapeHtml(firstName)}` : '';
  return WELCOME_MESSAGE
    .replace('${name}', name)
    .replace('${methods}', escapeHtml(methodsList));
}

bot.start(async (ctx) => {
  if (isPaused) {
    if (isAdmin(ctx.from?.id)) {
      isPaused = false;
      console.log(`Bot resumed by admin ${ctx.from?.id}`);
      await ctx.reply('Bot resumed. Invoices are enabled again.');
      return;
    }
    await ctx.reply('The bot is currently paused. Please try again later.');
    return;
  }
  await ctx.reply(renderWelcome(ctx.from?.first_name), {
    parse_mode: 'HTML',
    link_preview_options: { is_disabled: true },
  });
});

bot.help((ctx) =>
  ctx.reply(renderWelcome(ctx.from?.first_name), {
    parse_mode: 'HTML',
    link_preview_options: { is_disabled: true },
  }),
);

bot.command('pay', async (ctx) => {
  if (isPaused) {
    await ctx.reply('The bot is currently paused. Please try again later.');
    return;
  }

  const userId = ctx.from?.id;
  if (!userId) return;

  // ── Rate limit check ──────────────────────────────────
  if (isRateLimited(userId)) {
    await ctx.reply(
      '⚠️ You are sending too many requests.\nPlease wait a moment before trying again.',
    );
    return;
  }
  // ──────────────────────────────────────────────────────

  const raw = ctx.message.text.replace(/^\/pay(@\w+)?\s*/i, '').trim();
  if (!raw) {
    await ctx.reply('Usage: /pay <amount> [description]\nExample: /pay 10');
    return;
  }

  const [amountStr, ...descParts] = raw.split(/\s+/);
  const amount = Number(amountStr.replace(',', '.'));
  if (!Number.isFinite(amount) || amount <= 0) {
    await ctx.reply(`"${amountStr}" is not a valid amount. Example: /pay 10`);
    return;
  }

  const userDescription = descParts.join(' ').slice(0, 150);
  const apiDescription = userDescription || NOWPAYMENTS_DEFAULT_DESCRIPTION;

  if (currencies.length === 1) {
    await createAndReply(ctx, currencies[0], amount, apiDescription, userDescription);
    return;
  }

  const intentId = newIntent(userId, amount, apiDescription, userDescription);
  await ctx.reply(
    `Choose a payment method for <b>${formatAmountDisplay(amount)} ${escapeHtml(priceCurrency.toUpperCase())}</b>:`,
    {
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: currencies.map((code) => [
          { text: currencyLabel(code), callback_data: `p:${intentId}:${code}` },
        ]),
      },
    },
  );
});

bot.on('callback_query', async (ctx) => {
  const data = (ctx.callbackQuery as { data?: string }).data;
  if (!data || !data.startsWith('p:')) {
    await ctx.answerCbQuery();
    return;
  }

  // Dismiss the loading spinner without blocking — this round-trip runs
  // concurrently with the invoice creation below instead of in front of it.
  const ack = ctx.answerCbQuery().catch(() => {});

  if (isPaused) {
    await ctx.editMessageText('The bot is currently paused. Please try again later.');
    return;
  }

  const [, intentId, currency] = data.split(':');
  const userId = ctx.from?.id;
  if (!userId) return;

  if (!currencies.includes(currency)) {
    await ctx.editMessageText('That payment method is no longer available. Send /pay again.');
    return;
  }

  const intent = takeIntent(intentId, userId);
  if (!intent) {
    await ctx.editMessageText('This payment request has expired. Send /pay again.');
    return;
  }

  try {
    const invoice = await nowpayments.createInvoice({
      amount: intent.amount,
      priceCurrency,
      payCurrency: currency,
      description: intent.description,
      orderId: `tg-${userId}-${intentId}`,
      ipnCallbackUrl: NOWPAYMENTS_IPN_CALLBACK_URL,
      successUrl: NOWPAYMENTS_SUCCESS_URL,
    });
    await ctx.editMessageText(buildInvoiceMessage(invoice, currency, intent.displayDescription), {
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
    });
    await ack;
  } catch (err) {
    if (err instanceof NowPaymentsError) {
      await ctx.editMessageText(`The payment provider rejected the invoice:\n${err.message}`);
      return;
    }
    console.error('createInvoice failed', err);
    await ctx.editMessageText('Could not create the invoice. Please try again later.');
  }
});

async function createAndReply(
  ctx: Context,
  currency: string,
  amount: number,
  description: string,
  displayDescription: string,
): Promise<void> {
  try {
    const invoice = await nowpayments.createInvoice({
      amount,
      priceCurrency,
      payCurrency: currency,
      description,
      orderId: `tg-${ctx.from?.id ?? 'anon'}-${randomBytes(4).toString('hex')}`,
      ipnCallbackUrl: NOWPAYMENTS_IPN_CALLBACK_URL,
      successUrl: NOWPAYMENTS_SUCCESS_URL,
    });
    await ctx.reply(buildInvoiceMessage(invoice, currency, displayDescription), {
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
    });
  } catch (err) {
    if (err instanceof NowPaymentsError) {
      await ctx.reply(`The payment provider rejected the invoice:\n${err.message}`);
      return;
    }
    console.error('createInvoice failed', err);
    await ctx.reply('Could not create the invoice. Please try again later.');
  }
}

function buildInvoiceMessage(
  invoice: NowPaymentsInvoice,
  currency: string,
  displayDescription: string,
): string {
  const description =
    displayDescription || invoice.orderDescription || NOWPAYMENTS_DEFAULT_DESCRIPTION;
  return [
    '<b>New invoice!</b>',
    '',
    `<b>Invoice ID:</b> ${escapeHtml(invoice.id)}`,
    `<b>Amount:</b> ${formatAmountDisplay(invoice.priceAmount)} ${escapeHtml(invoice.priceCurrency.toUpperCase())}`,
    `<b>Pay with:</b> ${escapeHtml(currencyLabel(currency))}`,
    `<b>Description:</b> ${escapeHtml(description)}`,
    `<b>Payment Link:</b> <a href="${escapeHtml(invoice.invoiceUrl)}">${escapeHtml(invoice.invoiceUrl)}</a>`,
  ].join('\n');
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatAmountDisplay(amount: number): string {
  return Number.isInteger(amount) ? String(amount) : amount.toString();
}

bot.command('stop', async (ctx) => {
  const userId = ctx.from?.id;
  if (!isAdmin(userId)) {
    await ctx.reply('This command is restricted to bot admins.');
    return;
  }
  if (isPaused) {
    await ctx.reply('The bot is already paused. Send /start to resume.');
    return;
  }
  isPaused = true;
  console.log(`Bot paused by admin ${userId}`);
  await ctx.reply('Bot paused. Send /start to resume.');
});

bot.launch({ allowedUpdates: ['message', 'callback_query'] });
console.log('Bot started');

process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
