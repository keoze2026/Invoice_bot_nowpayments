import axios, { AxiosInstance } from 'axios';
import { Agent } from 'https';

const keepAliveAgent = new Agent({ keepAlive: true, keepAliveMsecs: 30_000, maxSockets: 64 });

export interface CreateInvoiceInput {
  amount: number;
  priceCurrency?: string;     // fiat the price is quoted in, default 'usd'
  payCurrency?: string;       // crypto the customer pays in, e.g. 'usdttrc20'
                              // omit to let the customer pick on the hosted page
  description?: string;
  orderId?: string;
  ipnCallbackUrl?: string;
  successUrl?: string;
  cancelUrl?: string;
}

export interface NowPaymentsInvoice {
  id: string;
  invoiceUrl: string;
  payCurrency: string | null;
  priceAmount: number;
  priceCurrency: string;
  orderId: string | null;
  orderDescription: string | null;
  createdAt: string;
  updatedAt: string;
}

interface CreateInvoiceResponse {
  id: string;
  order_id: string | null;
  order_description: string | null;
  price_amount: string | number;
  price_currency: string;
  pay_currency: string | null;
  invoice_url: string;
  created_at: string;
  updated_at: string;
}

export class NowPaymentsError extends Error {
  constructor(message: string, public readonly code?: number) {
    super(message);
    this.name = 'NowPaymentsError';
  }
}

export class NowPaymentsClient {
  private readonly http: AxiosInstance;

  constructor(
    private readonly apiKey: string,
    baseUrl = 'https://api.nowpayments.io/v1',
  ) {
    if (!apiKey) throw new Error('NOWPAYMENTS_API_KEY is required');

    this.http = axios.create({
      baseURL: baseUrl,
      headers: {
        'x-api-key': apiKey,
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      timeout: 15_000,
      httpsAgent: keepAliveAgent,
    });
  }

  /**
   * Creates a hosted invoice and returns its checkout URL. The customer pays
   * on NOWPayments' page — no account or login required on their side.
   */
  async createInvoice(input: CreateInvoiceInput): Promise<NowPaymentsInvoice> {
    const payload: Record<string, string | number> = {
      price_amount: formatAmount(input.amount),
      price_currency: input.priceCurrency ?? 'usd',
    };

    if (input.payCurrency) payload.pay_currency = input.payCurrency.toLowerCase();
    if (input.description) payload.order_description = input.description;
    if (input.orderId) payload.order_id = input.orderId;
    if (input.ipnCallbackUrl) payload.ipn_callback_url = input.ipnCallbackUrl;
    if (input.successUrl) payload.success_url = input.successUrl;
    if (input.cancelUrl) payload.cancel_url = input.cancelUrl;

    const { data, status } = await this.http.post<CreateInvoiceResponse>(
      '/invoice',
      payload,
      { validateStatus: () => true },
    );

    if (status < 200 || status >= 300) {
      const msg = (data as { message?: string }).message ?? `HTTP ${status}`;
      throw new NowPaymentsError(msg, status);
    }

    return {
      id: data.id,
      invoiceUrl: data.invoice_url ?? `https://nowpayments.io/payment/?iid=${data.id}`,
      payCurrency: data.pay_currency,
      priceAmount: Number(data.price_amount),
      priceCurrency: data.price_currency,
      orderId: data.order_id,
      orderDescription: data.order_description,
      createdAt: data.created_at,
      updatedAt: data.updated_at,
    };
  }

  /** Returns available pay-currency codes (useful for validating NOWPAYMENTS_CURRENCY). */
  async getCurrencies(): Promise<string[]> {
    const { data } = await this.http.get<{ currencies: string[] }>('/currencies');
    return data.currencies ?? [];
  }

  /** Lightweight health check — returns true when the API reports OK. */
  async getStatus(): Promise<boolean> {
    const { data } = await this.http.get<{ message: string }>('/status');
    return data.message === 'OK';
  }
}

function formatAmount(amount: number): number {
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error('Amount must be a positive number');
  }
  // Round to 2 decimal places for fiat price amounts
  return Math.round(amount * 100) / 100;
}
