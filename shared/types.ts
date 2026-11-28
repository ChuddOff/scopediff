/** ScopeDiff API v1. JSON keys are camelCase. IDs are opaque strings. */
export type ID = string;
export type DateOnly = string; // YYYY-MM-DD
export type Timestamp = string; // ISO 8601 UTC
export type OrderStatus = 'active' | 'completed';
export type ProposalStatus = 'draft' | 'pending' | 'countered' | 'approved' | 'rejected';
export type ChangeCategory = 'included' | 'extra' | 'unclear';
export type ShareFormat = 'pdf' | 'markdown' | 'text' | 'link';
export interface Service { id: ID; name: string; description: string; }
export type ServiceInput = Pick<Service, 'name'> & Partial<Pick<Service, 'description'>>;
export interface Order {
  id: ID;
  serviceId: ID | null;
  serviceSnapshot: Service | null;
  title: string;
  agreements: string;
  completedWork: string;
  deadline: DateOnly | null;
  externalUrl: string | null;
  status: OrderStatus;
  revision: number;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}
export interface OrderInput {
  serviceId?: ID | null;
  title: string;
  agreements?: string;
  completedWork?: string;
  deadline?: DateOnly | null;
  externalUrl?: string | null;
}
export interface OrderSummary extends Order { openProposalStatus: ProposalStatus | null; }
export interface ChangeItem {
  id: ID;
  title: string;
  description: string;
  category: ChangeCategory;
  reason: string;
  price: number | null; // integer RUB; null unknown, 0 explicitly free
}
export interface ProposalContent {
  title: string;
  items: ChangeItem[];
  deadline: DateOnly | null; // null = no proposed deadline change
  conditions: string;
  comment: string | null;
}
export interface ProposalVersion extends ProposalContent {
  id: ID;
  proposalId: ID;
  version: number;
  author: 'freelancer' | 'client';
  baseOrderRevision: number;
  createdAt: Timestamp;
}
export interface Proposal {
  id: ID;
  orderId: ID;
  title: string;
  status: ProposalStatus;
  currentVersionId: ID;
  publishedVersionId: ID | null;
  approvedVersionId: ID | null;
  shareUrl: string | null;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}
export interface ProposalDetail { proposal: Proposal; versions: ProposalVersion[]; }
export interface OrderDetail { order: Order; proposals: Proposal[]; }
export interface OrderImportResult { order: Order; proposal: Proposal | null; version: ProposalVersion | null; }
export interface AiMultipartInput<FilePart> {
  text?: string;
  /** Append up to 10 binary parts as "files" in array order. Each is at most 5_242_880 bytes, 9_500_000 total. */
  files?: readonly FilePart[];
}
export interface OrderImportInput<FilePart> extends AiMultipartInput<FilePart> {
  serviceId?: ID;
}
export interface ReviseProposalInput<FilePart> extends AiMultipartInput<FilePart>, VersionAction {}
export interface EnhanceDescriptionInput {
  kind: 'service' | 'order' | 'change_item' | 'conditions';
  title: string;
  currentText: string;
  dictation: string;
  context: string;
}
export interface EnhanceDescriptionResult { text: string; }
export interface ProposalResult { proposal: Proposal; version: ProposalVersion; }
export interface SessionResponse { token: string; }
export interface ApiError { error: { code: string; message: string; details?: unknown }; }
export interface VersionAction { expectedVersionId: ID; }
export type ProposalContentInput = Omit<ProposalContent, 'items'> & { items: Array<Omit<ChangeItem, 'id'> & { id: ID | null }> };
export interface UpdateProposal extends VersionAction { content: ProposalContentInput; }
export interface PublishProposal extends VersionAction { format: ShareFormat; }
export interface PdfLink { url: string; expiresAt: Timestamp; }
export interface PublicItem { id: ID; title: string; description: string; price: number | null; }
export interface PublicProposal {
  title: string;
  orderTitle: string;
  versionId: ID;
  version: number;
  status: ProposalStatus | 'editing';
  items: PublicItem[];
  deadline: DateOnly | null;
  conditions: string;
  comment: string | null;
  canRespond: boolean;
}
export interface PublicCounterContent {
  items: Array<Omit<PublicItem, 'id'> & { id: ID | null }>;
  deadline: DateOnly | null;
  conditions: string;
  comment: string | null;
}
export type PublicResponse =
  | (VersionAction & { action: 'approve' })
  | (VersionAction & { action: 'counter'; content: PublicCounterContent });

export type PublicDictationField =
  | { name: 'title' | 'description'; rowKey: string }
  | { name: 'conditions' | 'comment'; rowKey: null };
export interface PublicDictationRow {
  rowKey: string;
  id: ID | null;
  title: string;
  description: string;
  price: number | null;
}
export interface PublicDictationInput extends VersionAction {
  field: PublicDictationField;
  form: Omit<PublicCounterContent, 'items'> & { items: PublicDictationRow[] };
}
/** Multipart payload is JSON.stringify(PublicDictationInput). */
export interface PublicTranscribeInput<FilePart> { payload: string; audio: FilePart; }
export interface PublicEnhanceInput { payload: PublicDictationInput; dictation: string; }
export interface PublicDictationResult { text: string; }

/** POST /ai/transcribe also accepts the four enhance-description kinds. */
export type TranscribeKind =
  | 'service_import' | 'order_import' | 'proposal_create' | 'proposal_revise'
  | EnhanceDescriptionInput['kind'] | 'comment';

/** Multipart field values. FilePart is the host's binary file type. */
export interface TranscribeInput<FilePart> {
  kind: TranscribeKind;
  title: string;
  context: string;
  currentText: string;
  audio: FilePart;
}
export interface TranscribeResult { text: string; }

/** First WSS text message after open. */
export interface WsAuth { type: 'auth'; token: string; }
export interface ProposalEvent {
  type: 'proposal.countered' | 'proposal.approved';
  eventId: ID;
  orderId: ID;
  proposalId: ID;
  versionId: ID;
  occurredAt: Timestamp;
}
