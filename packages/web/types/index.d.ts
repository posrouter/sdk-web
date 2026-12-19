// Type surface for @posrouter/web (browser A-side client).

export type LaneState = "idle" | "connected" | "reconnecting" | "failed";

export interface POSRouterClientOptions {
  /** Origin-relative base where the bridge router is mounted. Default "/api". */
  baseUrl?: string;
  /** Open the SSE result stream on construction (skipped if no EventSource). Default true. */
  autoStream?: boolean;
  /** Override fetch (tests / SSR). */
  fetch?: typeof fetch;
  /** Override EventSource (tests / SSR / older webviews). */
  EventSource?: typeof EventSource;
  /** Supply the session id instead of letting the client mint one (advanced). */
  sessionId?: string;
}

export interface ConnectRequest {
  terminalId: string;
  merchantId: string;
  subMerchantId?: string | null;
}

export interface PayRequest {
  orderId: string;
  /** Integer minor units (cents). */
  amount: number;
  currency?: string;
  remark?: string;
  method?: string;
  attemptId?: string;
  metadata?: Record<string, unknown>;
}

export interface VoidRequest {
  orderId: string;
  attemptId?: string;
}

export interface RefundRequest {
  orderId: string;
  /** Integer minor units (cents). */
  amount: number;
  currency?: string;
  attemptId?: string;
}

export interface ConnectResult {
  ok: true;
  subjectPrefix: string;
  resultSubject: string;
  lane: ConnectRequest;
}

export interface SendResult {
  ok: true;
  subject: string;
  payload: Record<string, unknown>;
  attemptId: string;
}

export interface BridgeConfig {
  defaults: {
    terminalId: string;
    merchantId: string;
    currency: string;
    acquirerCode: string;
    participantCode: string;
  };
  /** The bridge decides the terminal; call connect() without arguments. */
  laneFromServer: boolean;
  keyConfigured: boolean;
  natsState: string;
}

/** Parsed PaymentResult coming back from the terminal (shape defined by the wire). */
export interface PaymentResult {
  status?: string;
  orderId?: string;
  attemptId?: string;
  /** Present instead of the parsed fields when the wire payload wasn't valid JSON. */
  raw?: string;
  [k: string]: unknown;
}

export type PaymentState =
  | "sending" | "sent" | "unconfirmed" | "claimed"
  | "approved" | "declined" | "cancelled" | "error";

/** A payment as the bridge knows it, independent of any open page. */
export interface TrackedPayment {
  kind: "pay" | "refund";
  terminalId: string;
  merchantId: string;
  subMerchantId: string | null;
  orderId: string;
  attemptId: string;
  amount: number;
  currency: string;
  status: PaymentState;
  sentAt: number;
  claimedAt: number | null;
  updatedAt: number;
  result: PaymentResult | null;
}

export interface QueryResult {
  ok: true;
  queryId: string;
  orderId: string;
  /** Empty = unknown, not "not charged". */
  answers: PaymentResult[];
}

export type POSRouterEvent =
  | "state"
  | "claimed"
  | "result"
  | "raw"
  | "natserror"
  | "open"
  | "error";

export class POSRouterClientError extends Error {
  constructor(code: string, message: string, payment?: TrackedPayment);
  code: string;
  payment?: TrackedPayment;
}

export class POSRouterClient {
  constructor(opts?: POSRouterClientOptions);

  readonly state: LaneState;
  readonly lane: ConnectRequest | null;
  /** Normalized base URL the client posts to. */
  readonly baseUrl: string;
  /** The session id sent on every request (query on the stream, header on POSTs). */
  readonly sessionId: string;

  on(event: "state", fn: (state: LaneState) => void): () => void;
  on(event: "claimed", fn: (claim: { orderId: string; attemptId: string }) => void): () => void;
  on(event: "result", fn: (result: PaymentResult) => void): () => void;
  on(event: "raw", fn: (raw: { subject: string; data: string }) => void): () => void;
  on(event: "natserror", fn: (err: { detail: unknown }) => void): () => void;
  on(event: "open" | "error", fn: (ev: unknown) => void): () => void;

  off(event: "state", fn: (state: LaneState) => void): void;
  off(event: "claimed", fn: (claim: { orderId: string; attemptId: string }) => void): void;
  off(event: "result", fn: (result: PaymentResult) => void): void;
  off(event: "raw", fn: (raw: { subject: string; data: string }) => void): void;
  off(event: "natserror", fn: (err: { detail: unknown }) => void): void;
  off(event: "open" | "error", fn: (ev: unknown) => void): void;

  openStream(): void;
  closeStream(): void;

  config(): Promise<BridgeConfig>;
  /** Omit the argument when the bridge picks the terminal (`config().laneFromServer`). */
  connect(req?: ConnectRequest): Promise<ConnectResult>;
  pay(req: PayRequest): Promise<SendResult>;
  void(req: VoidRequest): Promise<SendResult>;
  refund(req: RefundRequest): Promise<SendResult>;
  /** null = the bridge has no record; not "not charged". */
  getPayment(req: { orderId: string; attemptId?: string; kind?: "pay" | "refund" }): Promise<TrackedPayment | null>;
  queryStatus(req: {
    orderId: string; terminalId?: string; attemptId?: string;
    operation?: "pay" | "refund"; subMerchantId?: string; timeoutMs?: number;
  }): Promise<QueryResult>;
  cancelPendingPayment(orderId: string, attemptId?: string | null): void;
  disconnect(): Promise<{ ok: true }>;
  destroy(): void;
}

export default POSRouterClient;
