import axios, { AxiosInstance } from 'axios';
import { Agent } from 'https';

const keepAliveAgent = new Agent({ keepAlive: true, keepAliveMsecs: 30_000, maxSockets: 64 });

export interface CreatePaymentInput {
  amount: number;
  currency: string;           // pay currency, e.g. 'usdttrc20'
  priceCurrency?: string;     // price currency, default 'usd'
  description?: string;
  orderId?: string;
  customerEmail?: string;
}

export interface NowPaymentsPayment {
  paymentId: string;
  paymentStatus: string;
  payAddress: string;
  payCurrency: string;
  payAmount: number;
  priceAmount: number;
  priceCurrency: string;
  orderId: string | null;
  orderDescription: string | null;
  invoiceUrl: string;
  createdAt: string;
  updatedAt: string;
}

interface CreatePaymentResponse {
  payment_id: string;
  payment_status: string;
  pay_address: string;
  pay_currency: string;
  pay_amount: number;
  price_amount: number;
  price_currency: string;
  order_id: string | null;
  order_description: string | null;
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

  async createPayment(input: CreatePaymentInput): Promise<NowPaymentsPayment> {
    const payload: Record<string, string | number> = {
      price_amount: formatAmount(input.amount),
      price_currency: input.priceCurrency ?? 'usd',
      pay_currency: input.currency.toLowerCase(),
    };

    if (input.description) payload.order_description = input.description;
    if (input.orderId) payload.order_id = input.orderId;
    if (input.customerEmail) payload.customer_email = input.customerEmail;

    const { data, status } = await this.http.post<CreatePaymentResponse>(
      '/payment',
      payload,
      { validateStatus: () => true },
    );

    if (status < 200 || status >= 300) {
      const msg = (data as { message?: string }).message ?? `HTTP ${status}`;
      throw new NowPaymentsError(msg, status);
    }

    return {
      paymentId: data.payment_id,
      paymentStatus: data.payment_status,
      payAddress: data.pay_address,
      payCurrency: data.pay_currency,
      payAmount: data.pay_amount,
      priceAmount: data.price_amount,
      priceCurrency: data.price_currency,
      orderId: data.order_id,
      orderDescription: data.order_description,
      invoiceUrl: data.invoice_url ?? `https://nowpayments.io/payment/?iid=${data.payment_id}`,
      createdAt: data.created_at,
      updatedAt: data.updated_at,
    };
  }

  /** Returns available currency codes (useful for validating NOWPAYMENTS_CURRENCY) */
  async getCurrencies(): Promise<string[]> {
    const { data } = await this.http.get<{ currencies: string[] }>('/currencies');
    return data.currencies ?? [];
  }
}

function formatAmount(amount: number): number {
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error('Amount must be a positive number');
  }
  // Round to 2 decimal places for fiat price amounts
  return Math.round(amount * 100) / 100;
}
