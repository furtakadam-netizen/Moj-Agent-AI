import { useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { Link } from 'wouter';
import { useGetAgentStatus, useHealthCheck, useSearchFlights, useCreateAgentTask, useDecideAgentTask, useListHumanActions, useCompleteHumanAction, getGetAgentStatusQueryKey, getHealthCheckQueryKey, getListHumanActionsQueryKey } from '@workspace/api-client-react';
import type { AgentMessageResponse, AgentTaskResponse, MemoryContext, FlightSearchResponse, HumanAction, AgentStatus } from '@workspace/api-client-react';
import { ArrowUp, CalendarDays, Check, ChevronDown, Copy, FileText, LoaderCircle, LockKeyhole, MessageSquareText, Plane, RefreshCw, Search, Send, SlidersHorizontal, Terminal, UserRound, X, Zap, Activity } from 'lucide-react';
import { AgentMark, AgentShell } from '@/components/agent-shell';

type ChatItem = { id: string; role: 'user' | 'assistant'; content: string; response?: AgentMessageResponse; task?: AgentTaskResponse };

const starterMessages: ChatItem[] = [
  { id: 'welcome', role: 'assistant', content: 'Dzień dobry, Anno. Jestem gotowy — bez pośpiechu, z pełnym wglądem w to, co przekazujesz. Od czego zaczynamy?' },
];

const initialMemory: MemoryContext = {
  recentMessages: [],
  relevantNotes: ['Woli krótkie, konkretne podsumowania', 'Planuje urlop na początku czerwca'],
  preferences: ['Język: polski', 'Strefa czasowa: Europe/Warsaw'],
  projects: [],
};
const CHAT_KEY = 'moj-agent-chat';
const CONTEXT_KEY = 'moj-agent-context';
const SETTINGS_KEY = 'moj-agent-memory';

function readLocal<T>(key: string, fallback: T): T {
  try {
    const value = localStorage.getItem(key);
    return value ? (JSON.parse(value) as T) : fallback;
  } catch {
    return fallback;
  }
}

function conversationMemoryEnabled(): boolean {
  return readLocal<{ conversation?: boolean }>(SETTINGS_KEY, {}).conversation ?? false;
}

function DotStatus({ state }: { state: string }) {
  const ready = state === 'ready' || state === 'completed';
  return <span className={`inline-block h-1.5 w-1.5 rounded-full ${ready ? 'bg-primary' : state === 'working' ? 'bg-accent animate-breathe' : 'bg-muted-foreground/50'}`} />;
}

function MessageBubble({ item, onShowTools, onHumanDecision, decisionPending }: { item: ChatItem; onShowTools: (response: AgentMessageResponse) => void; onHumanDecision: (planId: string, decision: 'APPROVE' | 'REJECT') => void; decisionPending: boolean }) {
  const isUser = item.role === 'user';
  const [copied, setCopied] = useState(false);
  const task = item.task;
  const taskStatus = task?.status;
  const partialResult = task?.failureInfo as { kind?: string; researchComplete?: boolean } | null;
  const isPartialResult = partialResult?.kind === 'PARTIAL_RESULT';
  const researchComplete = partialResult?.researchComplete === true;
  const localApprovalWaiting = task?.status === 'WAITING_HUMAN' &&
    partialResult?.kind === 'HUMAN_APPROVAL';
  const copyResponse = async () => {
    try {
      await navigator.clipboard.writeText(item.content);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard access can be denied by the browser; keep the message unchanged.
    }
  };
  return (
    <article className={`animate-rise flex gap-3 ${isUser ? 'flex-row-reverse' : ''}`} data-testid={`message-${item.id}`}>
      <div className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-xl ${isUser ? 'bg-accent text-accent-foreground' : 'bg-primary/10 text-primary'}`}>
        {isUser ? <UserRound size={15} /> : <AgentMark small />}
      </div>
      <div className={`max-w-[min(620px,82%)] ${isUser ? 'items-end' : ''}`}>
        <div className={`rounded-2xl px-4 py-3.5 text-sm leading-6 ${isUser ? 'rounded-tr-md bg-sidebar text-sidebar-foreground' : 'rounded-tl-md border border-border bg-card shadow-xs'}`}>
          {item.content}
        </div>
        {task && <div className="mt-2 rounded-xl border border-border/80 bg-muted/35 px-3 py-2.5" data-testid={`status-plan-${item.id}`}>
          <div className="flex items-center justify-between gap-3 font-mono-app text-[9px] uppercase tracking-[0.12em] text-muted-foreground">
            <span>plan / {isPartialResult ? 'częściowy wynik' : taskStatus?.toLowerCase().replaceAll('_', ' ')}</span>
            <span>{task.currentStep}/{task.steps.length}</span>
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            {task.steps.map((step, index) => <span key={step.id} className="inline-flex items-center gap-1.5">
              <span className={`rounded-full px-2 py-1 font-mono-app text-[9px] ${step.status === 'COMPLETED' ? 'bg-primary/10 text-primary' : step.status === 'FAILED' ? 'bg-destructive/10 text-destructive' : step.status === 'EXECUTING' || step.status === 'WAITING_LOCAL' ? 'bg-accent/20 text-accent-foreground' : 'bg-background text-muted-foreground'}`}>
                {step.sequence}. {step.toolName === 'final.synthesis' ? 'synteza' : step.toolName}
              </span>
              {index < task.steps.length - 1 && <span className="text-muted-foreground/40">→</span>}
            </span>)}
          </div>
          {isPartialResult && <div className="mt-3 rounded-lg border border-accent/30 bg-accent/10 px-3 py-2.5 text-xs leading-5 text-accent-foreground" data-testid={`status-partial-result-${item.id}`}>
            {researchComplete
              ? 'Research został wykonany. Końcowa synteza modelu jest obecnie niedostępna; poniżej pokazano wyłącznie dane z wykonanych narzędzi.'
              : 'Research nie został jeszcze w pełni zakończony. Poniżej pokazano częściowy wynik oraz rzeczywisty powód zatrzymania.'}
          </div>}
          {task.decision && <div className="mt-3 border-t border-border/70 pt-3" data-testid={`decision-plan-${item.id}`}>
            <div className="flex items-center justify-between gap-2">
              <span className="font-mono-app text-[9px] uppercase tracking-[0.12em] text-primary">decyzja / {task.decision.source}</span>
              <span className="rounded-full bg-primary/10 px-2 py-1 font-mono-app text-[9px] text-primary">{task.decision.decision}</span>
            </div>
            <p className="mt-2 text-xs leading-5 text-muted-foreground">{task.decision.response ?? task.decision.request ?? task.decision.reason}</p>
             {(localApprovalWaiting || (task.decision.decision === 'human_required' && task.status === 'WAITING_HUMAN' && !task.steps.some((step) => step.toolName === 'human.action' && step.status === 'WAITING_HUMAN'))) && <div className="mt-3 flex flex-wrap gap-2">
              <button type="button" disabled={decisionPending} onClick={() => onHumanDecision(task.planId, 'APPROVE')} className="rounded-lg bg-primary px-3 py-2 text-[10px] font-bold uppercase tracking-[0.08em] text-primary-foreground disabled:opacity-50" data-testid={`button-approve-${item.id}`}>Zatwierdź</button>
              <button type="button" disabled={decisionPending} onClick={() => onHumanDecision(task.planId, 'REJECT')} className="rounded-lg border border-destructive/25 px-3 py-2 text-[10px] font-bold uppercase tracking-[0.08em] text-destructive disabled:opacity-50" data-testid={`button-reject-${item.id}`}>Odrzuć</button>
            </div>}
          </div>}
        </div>}
        {!isUser && <button type="button" onClick={copyResponse} className="mt-2 inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-[10px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground" aria-label={copied ? 'Skopiowano' : 'Kopiuj'} data-testid={`button-copy-message-${item.id}`}>
          {copied ? <Check size={12} className="text-primary" /> : <Copy size={12} />}
          {copied ? 'Skopiowano' : 'Kopiuj'}
        </button>}
        {item.response?.toolResults?.length ? (
          <button type="button" onClick={() => onShowTools(item.response as AgentMessageResponse)} className="mt-2 inline-flex items-center gap-2 rounded-lg border border-primary/20 bg-primary/5 px-2.5 py-1.5 font-mono-app text-[10px] uppercase tracking-[0.12em] text-primary transition-colors hover:bg-primary/10" data-testid={`button-tools-${item.id}`}>
            <Terminal size={12} /> {item.response.toolResults.length} wynik{item.response.toolResults.length === 1 ? '' : 'i'} narzędzia <ArrowUp size={11} className="rotate-45" />
          </button>
        ) : null}
      </div>
    </article>
  );
}

function MessageSkeleton() {
  return <div className="flex gap-3" data-testid="loading-message"><div className="h-8 w-8 animate-pulse rounded-xl bg-primary/10" /><div className="space-y-2"><div className="h-3 w-36 animate-pulse rounded bg-muted-foreground/15" /><div className="h-12 w-72 animate-pulse rounded-2xl bg-card" /></div></div>;
}

function MemoryRail({ memory, setMemory }: { memory: MemoryContext; setMemory: (memory: MemoryContext) => void }) {
  const [open, setOpen] = useState(true);
  const removeNote = (note: string) => setMemory({ ...memory, relevantNotes: memory.relevantNotes.filter((item) => item !== note) });
  return (
    <aside className={`rounded-[22px] border border-border bg-card shadow-xs transition-all ${open ? 'p-5' : 'p-3'}`} data-testid="panel-memory">
      <button type="button" onClick={() => setOpen(!open)} className="flex w-full items-center justify-between text-left" data-testid="button-toggle-memory">
        <span className="flex items-center gap-2.5"><span className="flex h-8 w-8 items-center justify-center rounded-xl bg-accent/20 text-accent-foreground"><LockKeyhole size={15} /></span><span className="font-display text-sm font-semibold">Kontekst rozmowy</span></span><ChevronDown size={16} className={`text-muted-foreground transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && <div className="mt-5 space-y-5">
        <div><div className="mb-2 flex items-center justify-between"><span className="font-mono-app text-[9px] uppercase tracking-[0.15em] text-muted-foreground">przekazane teraz</span><span className="rounded-full bg-primary/10 px-2 py-0.5 font-mono-app text-[9px] text-primary">{memory.relevantNotes.length + memory.preferences.length}</span></div>
          <div className="space-y-2">
            {memory.relevantNotes.map((note, index) => <div className="group flex items-start gap-2 rounded-xl bg-muted/70 px-3 py-2.5 text-xs leading-5" key={note}><FileText size={13} className="mt-0.5 shrink-0 text-primary" /><span className="flex-1">{note}</span><button type="button" onClick={() => removeNote(note)} className="opacity-0 transition-opacity group-hover:opacity-100" aria-label={`Usuń ${note}`} data-testid={`button-remove-note-${index}`}><X size={13} className="text-muted-foreground hover:text-destructive" /></button></div>)}
            {memory.preferences.map((pref) => <div className="flex items-start gap-2 rounded-xl border border-dashed border-border px-3 py-2.5 text-xs leading-5 text-muted-foreground" key={pref}><SlidersHorizontal size={13} className="mt-0.5 shrink-0" /><span>{pref}</span></div>)}
          </div>
        </div>
        <div className="border-t border-border pt-4"><div className="flex items-center gap-2 text-[11px] font-semibold"><EyeIcon /><span>Bez pełnej historii</span></div><p className="mt-1.5 text-[11px] leading-5 text-muted-foreground">Agent widzi tylko ten wycinek, który jest potrzebny do odpowiedzi.</p></div>
      </div>}
    </aside>
  );
}

function EyeIcon() { return <span className="flex h-5 w-5 items-center justify-center rounded-full bg-primary/10 text-primary"><LockKeyhole size={11} /></span>; }

function StatusPanel({ status, loading, error, onRetry }: { status?: AgentStatus; loading: boolean; error: boolean; onRetry: () => void }) {
  if (loading) return <div className="rounded-[22px] border border-border bg-card p-5"><div className="h-4 w-32 animate-pulse rounded bg-muted" /><div className="mt-4 h-16 animate-pulse rounded-xl bg-muted" /></div>;
  if (error || !status) return <div className="rounded-[22px] border border-destructive/20 bg-destructive/5 p-5" data-testid="status-agent-error"><p className="text-sm font-semibold">Status agenta niedostępny</p><p className="mt-1 text-xs text-muted-foreground">Możesz nadal pisać. Spróbuj odświeżyć za chwilę.</p><button type="button" onClick={onRetry} className="mt-3 inline-flex items-center gap-2 text-xs font-semibold text-destructive" data-testid="button-retry-status"><RefreshCw size={13} /> Spróbuj ponownie</button></div>;
  const capabilityById = new Map(status.capabilityStatus.map((capability) => [capability.capability, capability]));
  const providerLabel = (capability: AgentStatus['capabilityStatus'][number]) => capability.state === 'ready'
    ? `provider: ${capability.providerId ?? 'wybrany'}`
    : capability.reason === 'ambiguous'
      ? `wieloznaczne (${capability.availableProviders.join(', ')})`
      : 'provider niedostępny';
  const toolRows = status.tools.map((tool) => {
    const capability = capabilityById.get(tool.id);
    return (
      <div className="flex items-center justify-between gap-3 text-xs" key={tool.id}>
        <span className="flex min-w-0 items-center gap-2 text-muted-foreground">
          <DotStatus state={tool.state} />
          <span className="min-w-0 truncate">
            {tool.label}
            {capability?.providerId && <span className="ml-1.5 font-mono-app text-[9px] text-muted-foreground/55">· {capability.providerId}</span>}
          </span>
        </span>
        <span className="shrink-0 font-mono-app text-[9px] text-muted-foreground/60">
          {tool.state === 'ready' ? 'gotowe' : tool.state === 'planned' ? 'wkrótce' : 'ograniczone'}
        </span>
      </div>
    );
  });
  const capabilityRows = status.capabilityStatus.map((capability) => (
    <div className="flex items-center justify-between gap-3 text-xs" key={capability.capability} data-testid={`capability-status-${capability.capability}`}>
      <span className="flex min-w-0 items-center gap-2 text-muted-foreground">
        <DotStatus state={capability.state} />
        <span className="truncate">{capability.capability}</span>
      </span>
      <span className={`shrink-0 text-right font-mono-app text-[9px] ${capability.state === 'ready' ? 'text-primary' : 'text-destructive/80'}`}>
        {providerLabel(capability)}
      </span>
    </div>
  ));
  return <div className="rounded-[22px] border border-border bg-card p-5 shadow-xs" data-testid="panel-agent-status">
    <div className="flex items-center justify-between"><div className="flex items-center gap-2"><span className="relative flex h-2 w-2"><span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-primary/60" /><span className="relative inline-flex h-2 w-2 rounded-full bg-primary" /></span><span className="font-mono-app text-[10px] uppercase tracking-[0.15em] text-primary">{status.state === 'ready' ? 'agent gotowy' : status.state}</span></div><span className="font-mono-app text-[9px] text-muted-foreground">v. lokalny</span></div>
    <div className="mt-4 flex items-end justify-between"><div><h2 className="font-display text-lg font-semibold">{status.name}</h2><p className="mt-1 text-xs text-muted-foreground">{status.privacy}</p></div><Activity size={20} className="text-primary/45" /></div>
    <div className="mt-5 border-t border-border pt-4"><p className="mb-2 font-mono-app text-[9px] uppercase tracking-[0.15em] text-muted-foreground">narzędzia</p><div className="space-y-2">{toolRows}</div>
    <div className="mt-5 border-t border-border pt-4"><div className="mb-2 flex items-center justify-between"><p className="font-mono-app text-[9px] uppercase tracking-[0.15em] text-muted-foreground">capabilities / provider</p><span className="font-mono-app text-[9px] text-muted-foreground/55">{status.capabilityStatus.length}</span></div><div className="space-y-2">{capabilityRows}</div><p className="mt-4 text-[10px] leading-4 text-muted-foreground/70"><span className="font-semibold text-foreground">{status.capabilityStatus.filter((capability) => capability.state === 'ready').length} możliwości</span> aktywnych dla tego agenta</p></div></div>
  </div>;
}

function HumanActionPanel({ actions, loading, submittingId, onSubmit }: { actions: HumanAction[]; loading: boolean; submittingId?: string; onSubmit: (requestId: string, result: string) => void }) {
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  if (loading) return <div className="rounded-[22px] border border-border bg-card p-5"><div className="h-4 w-40 animate-pulse rounded bg-muted" /><div className="mt-4 h-20 animate-pulse rounded-xl bg-muted" /></div>;
  return <div className="rounded-[22px] border border-accent/35 bg-accent/5 p-5 shadow-xs" data-testid="panel-human-actions">
    <div className="flex items-start justify-between gap-3">
      <div><div className="font-mono-app text-[9px] uppercase tracking-[0.15em] text-accent-foreground">human gateway</div><h2 className="mt-1 font-display text-lg font-semibold">Czynności do wykonania</h2></div>
      <span className="rounded-full bg-accent/20 px-2 py-1 font-mono-app text-[9px] text-accent-foreground">{actions.length}</span>
    </div>
    {actions.length === 0 ? <p className="mt-4 text-xs leading-5 text-muted-foreground">Brak oczekujących czynności. Agent poprosi tutaj, gdy potrzebna będzie Twoja pomoc.</p> : <div className="mt-4 space-y-4">
      {actions.map((action) => {
        const value = drafts[action.requestId] ?? '';
        const submitting = submittingId === action.requestId;
        return <form key={action.requestId} onSubmit={(event) => { event.preventDefault(); if (value.trim()) onSubmit(action.requestId, value.trim()); }} className="rounded-2xl border border-border bg-card p-4" data-testid={`human-action-${action.requestId}`}>
          <div className="flex items-center justify-between gap-2"><span className="rounded-full bg-accent/20 px-2 py-1 font-mono-app text-[9px] uppercase tracking-[0.1em] text-accent-foreground">HUMAN_ACTION / WAITING</span><span className="font-mono-app text-[9px] text-muted-foreground">plan {action.planId.slice(0, 8)}</span></div>
          <p className="mt-3 text-sm font-semibold leading-5">{action.instruction}</p>
          <div className="mt-3 space-y-2 text-xs leading-5"><p><span className="font-semibold text-foreground">Dlaczego:</span> <span className="text-muted-foreground">{action.reason}</span></p><p><span className="font-semibold text-foreground">Agent oczekuje:</span> <span className="text-muted-foreground">{action.expectedResult}</span></p></div>
          <label className="mt-4 block text-[10px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">Przekaż wynik<textarea value={value} onChange={(event) => setDrafts((current) => ({ ...current, [action.requestId]: event.target.value }))} placeholder="Opisz, co udało Ci się zrobić lub odczytać..." rows={3} maxLength={5000} className="mt-1.5 w-full resize-y rounded-xl border border-input bg-background px-3 py-2.5 text-sm font-normal normal-case tracking-normal outline-none ring-accent/20 transition focus:ring-4" data-testid={`input-human-action-result-${action.requestId}`} /></label>
          <button type="submit" disabled={!value.trim() || submitting} className="mt-3 flex w-full items-center justify-center gap-2 rounded-xl bg-accent py-2.5 text-xs font-bold text-accent-foreground transition hover:brightness-105 disabled:cursor-not-allowed disabled:opacity-50" data-testid={`button-complete-human-action-${action.requestId}`}>{submitting ? <LoaderCircle size={14} className="animate-spin" /> : <Check size={14} />} Zakończ czynność</button>
        </form>;
      })}
    </div>}
  </div>;
}

function FlightPanel({ onClose, onResult }: { onClose: () => void; onResult: (result: FlightSearchResponse) => void }) {
  const search = useSearchFlights();
  const [form, setForm] = useState({ origin: 'WAW', destination: 'BCN', departureDate: '2025-06-05', adults: '1' });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    search.mutate({ data: { ...form, adults: Number(form.adults) } }, { onSuccess: (result) => onResult(result) });
  };
  return <div className="absolute bottom-[calc(100%+12px)] left-0 z-20 w-[min(400px,calc(100vw-40px))] animate-rise rounded-[22px] border border-border bg-card p-5 shadow-xl" data-testid="panel-flight-search">
    <div className="flex items-start justify-between"><div><div className="font-mono-app text-[9px] uppercase tracking-[0.15em] text-primary">narzędzie / podróże</div><h3 className="mt-1 font-display text-lg font-semibold">Znajdź lot</h3></div><button type="button" onClick={onClose} className="rounded-lg p-1.5 text-muted-foreground hover:bg-muted" aria-label="Zamknij wyszukiwarkę" data-testid="button-close-flight-search"><X size={16} /></button></div>
    <form onSubmit={submit} className="mt-4 space-y-3">
      <div className="grid grid-cols-2 gap-2"><label className="text-[10px] font-semibold text-muted-foreground">Wylot<input required maxLength={3} value={form.origin} onChange={(e) => setForm({ ...form, origin: e.target.value.toUpperCase() })} className="mt-1 w-full rounded-xl border border-input bg-background px-3 py-2.5 font-mono-app text-sm uppercase outline-none ring-primary/20 transition focus:ring-4" data-testid="input-flight-origin" /></label><label className="text-[10px] font-semibold text-muted-foreground">Cel<input required maxLength={3} value={form.destination} onChange={(e) => setForm({ ...form, destination: e.target.value.toUpperCase() })} className="mt-1 w-full rounded-xl border border-input bg-background px-3 py-2.5 font-mono-app text-sm uppercase outline-none ring-primary/20 transition focus:ring-4" data-testid="input-flight-destination" /></label></div>
      <label className="block text-[10px] font-semibold text-muted-foreground">Data wylotu<div className="relative mt-1"><CalendarDays size={14} className="absolute left-3 top-3 text-muted-foreground" /><input required type="date" value={form.departureDate} onChange={(e) => setForm({ ...form, departureDate: e.target.value })} className="w-full rounded-xl border border-input bg-background py-2.5 pl-9 pr-3 text-sm outline-none ring-primary/20 transition focus:ring-4" data-testid="input-flight-date" /></div></label>
      <label className="block text-[10px] font-semibold text-muted-foreground">Podróżni<select value={form.adults} onChange={(e) => setForm({ ...form, adults: e.target.value })} className="mt-1 w-full rounded-xl border border-input bg-background px-3 py-2.5 text-sm outline-none" data-testid="select-flight-adults"><option value="1">1 dorosły</option><option value="2">2 dorosłych</option><option value="3">3 dorosłych</option></select></label>
      <button type="submit" disabled={search.isPending} className="flex w-full items-center justify-center gap-2 rounded-xl bg-primary py-3 text-xs font-bold text-primary-foreground transition hover:brightness-105 disabled:opacity-60" data-testid="button-submit-flight-search">{search.isPending ? <LoaderCircle size={15} className="animate-spin" /> : <Search size={15} />} {search.isPending ? 'Szukam...' : 'Szukaj połączeń'}</button>
      {search.isError && <p className="text-xs text-destructive" data-testid="text-flight-error">Nie udało się pobrać ofert. Spróbuj ponownie.</p>}
    </form>
  </div>;
}

function FlightResults({ result, onClose }: { result: FlightSearchResponse; onClose: () => void }) {
  return <div className="absolute bottom-[calc(100%+12px)] left-0 z-20 w-[min(520px,calc(100vw-40px))] animate-rise rounded-[22px] border border-border bg-card p-5 shadow-xl" data-testid="panel-flight-results">
    <div className="flex items-start justify-between"><div><div className="font-mono-app text-[9px] uppercase tracking-[0.15em] text-primary">wynik narzędzia / {result.source === 'DEMO_OFFER' ? 'tryb demonstracyjny' : 'na żywo'}</div><h3 className="mt-1 font-display text-lg font-semibold">{result.query.origin} → {result.query.destination}</h3></div><button type="button" onClick={onClose} className="rounded-lg p-1.5 text-muted-foreground hover:bg-muted" aria-label="Zamknij wyniki" data-testid="button-close-flight-results"><X size={16} /></button></div>
    <div className="mt-4 max-h-[300px] space-y-2 overflow-auto pr-1">{result.offers.map((offer) => <div key={offer.id} className="rounded-xl border border-border p-3.5 transition hover:border-primary/35"><div className="flex items-center justify-between"><div className="flex items-center gap-2.5"><span className="flex h-7 w-7 items-center justify-center rounded-lg bg-primary/10 text-primary"><Plane size={14} /></span><span className="text-xs font-bold">{offer.airline}</span></div><span className="font-display text-base font-semibold">{offer.price} {offer.currency}</span></div><div className="mt-3 grid grid-cols-[1fr_auto_1fr] items-center gap-2 text-xs"><div><p className="font-mono-app text-sm">{offer.departure}</p><p className="mt-0.5 text-[10px] text-muted-foreground">{offer.route.split('→')[0]}</p></div><div className="flex flex-col items-center text-muted-foreground"><span className="font-mono-app text-[9px]">{offer.duration}</span><span className="my-1 h-px w-12 bg-border" /></div><div className="text-right"><p className="font-mono-app text-sm">{offer.arrival}</p><p className="mt-0.5 text-[10px] text-muted-foreground">{offer.route.split('→')[1]}</p></div></div></div>)}</div>
  </div>;
}

function ToolDrawer({ response, onClose }: { response: AgentMessageResponse; onClose: () => void }) {
  return <div className="fixed inset-0 z-50 flex items-end justify-center bg-foreground/20 p-4 backdrop-blur-sm md:items-center" onClick={onClose}><section onClick={(e) => e.stopPropagation()} className="max-h-[80vh] w-full max-w-xl animate-rise overflow-auto rounded-[26px] border border-border bg-card p-6 shadow-xl" data-testid="drawer-tool-results"><div className="flex items-start justify-between"><div><div className="font-mono-app text-[9px] uppercase tracking-[0.2em] text-primary">ślad wykonania</div><h2 className="mt-1 font-display text-xl font-semibold">Co zrobił agent</h2></div><button type="button" onClick={onClose} className="rounded-xl p-2 text-muted-foreground hover:bg-muted" aria-label="Zamknij wyniki" data-testid="button-close-tool-drawer"><X size={18} /></button></div><div className="mt-5 space-y-3">{response.toolResults.map((tool) => <div className="rounded-2xl border border-border bg-muted/45 p-4" key={tool.tool}><div className="flex items-center justify-between"><span className="flex items-center gap-2 text-sm font-semibold"><span className="flex h-7 w-7 items-center justify-center rounded-lg bg-primary/10 text-primary"><Zap size={14} /></span>{tool.label}</span><span className="flex items-center gap-1.5 font-mono-app text-[9px] uppercase text-primary"><Check size={12} /> {tool.status === 'demo' ? 'demo' : 'gotowe'}</span></div><p className="mt-3 text-xs leading-5 text-muted-foreground">{tool.summary}</p><pre className="mt-3 overflow-auto rounded-xl bg-sidebar p-3 font-mono-app text-[10px] leading-5 text-sidebar-foreground/75">{JSON.stringify(tool.data, null, 2)}</pre></div>)}</div><div className="mt-5 flex items-center gap-2 border-t border-border pt-4 text-[10px] text-muted-foreground"><LockKeyhole size={13} className="text-primary" /> Pamięć użyta: {response.memoryUsed} elementów · {response.memoryPolicy}</div></section></div>;
}

export default function Workspace() {
  const statusQuery = useGetAgentStatus({ query: { queryKey: getGetAgentStatusQueryKey(), retry: 1 } });
  const healthQuery = useHealthCheck({ query: { queryKey: getHealthCheckQueryKey(), retry: 1 } });
  const sendTask = useCreateAgentTask();
  const decideTask = useDecideAgentTask();
  const humanActionsQuery = useListHumanActions({ query: { queryKey: getListHumanActionsQueryKey(), refetchOnMount: 'always', staleTime: 0 } });
  const completeHumanAction = useCompleteHumanAction();
  const [messages, setMessages] = useState<ChatItem[]>(() =>
    conversationMemoryEnabled() ? readLocal<ChatItem[]>(CHAT_KEY, starterMessages) : starterMessages,
  );
  const [memory, setMemory] = useState<MemoryContext>(() => readLocal<MemoryContext>(CONTEXT_KEY, initialMemory));
  const [draft, setDraft] = useState('');
  const [showMemory, setShowMemory] = useState(false);
  const [showFlights, setShowFlights] = useState(false);
  const [flightResult, setFlightResult] = useState<FlightSearchResponse>();
  const [toolResponse, setToolResponse] = useState<AgentMessageResponse>();
  const [sendError, setSendError] = useState('');
  const [humanActionError, setHumanActionError] = useState('');
  const [retryRequest, setRetryRequest] = useState<{ message: string; idempotencyKey: string }>();
  const status = statusQuery.data;
  const suggestions = useMemo(() => ['Zaplanuj mi spokojny poranek', 'Co mam dziś najważniejszego?', 'Znajdź lot do Barcelony'], []);
  const submit = (event?: FormEvent, retry?: { message: string; idempotencyKey: string }) => {
    event?.preventDefault();
    const clean = retry?.message ?? draft.trim();
    if (!clean || sendTask.isPending) return;
    setSendError('');
    const request = retry ?? { message: clean, idempotencyKey: crypto.randomUUID() };
    setRetryRequest(request);
    if (!retry) {
      const userItem: ChatItem = { id: `user-${Date.now()}`, role: 'user', content: clean };
      setMessages((current) => [...current, userItem]);
      setDraft('');
    }
    const context: MemoryContext = { ...memory, recentMessages: messages.slice(-4).map(({ role, content }) => ({ role, content })) };
    sendTask.mutate({ data: { message: clean, memory: context, idempotencyKey: request.idempotencyKey } }, {
      onSuccess: (task) => {
        setRetryRequest(undefined);
        void humanActionsQuery.refetch();
        const response = task.finalResult ?? undefined;
        setMessages((current) => [...current, {
          id: `assistant-${Date.now()}`,
          role: 'assistant',
          content: response?.reply ?? (task.status === 'WAITING_HUMAN' ? 'Zadanie czeka na decyzję człowieka.' : task.status === 'WAITING_LOCAL' ? 'Zadanie czeka na połączenie z lokalnym urządzeniem.' : 'Zadanie nie zostało zakończone.'),
          response,
          task,
        }]);
      },
      onError: () => setSendError('Nie udało się uzyskać odpowiedzi. Twoja wiadomość nie została zapisana po stronie agenta.')
    });
  };
  const pickSuggestion = (suggestion: string) => { setDraft(suggestion); window.setTimeout(() => document.getElementById('agent-composer')?.focus(), 0); };
  const handleHumanDecision = (planId: string, decision: 'APPROVE' | 'REJECT') => {
    decideTask.mutate({ planId, data: { decision, idempotencyKey: crypto.randomUUID(), ttlMs: 60_000 } }, {
      onSuccess: (task) => setMessages((current) => current.map((item) => item.task?.planId === planId ? {
        ...item,
        content: task.finalResult?.reply ?? (task.status === 'WAITING_HUMAN' ? 'Zadanie nadal czeka na decyzję człowieka.' : task.status === 'WAITING_LOCAL' ? 'Zadanie nadal czeka na lokalne urządzenie.' : task.status === 'FAILED' ? 'Zadanie zostało odrzucone.' : 'Zadanie zostało wznowione.'),
        response: task.finalResult ?? item.response,
        task,
      } : item)),
      onError: () => setSendError('Nie udało się zapisać decyzji. Spróbuj ponownie.')
    });
  };
  const handleHumanActionResult = (requestId: string, result: string) => {
    setHumanActionError('');
    completeHumanAction.mutate({ requestId, data: { result, idempotencyKey: crypto.randomUUID() } }, {
      onSuccess: (task) => {
        void humanActionsQuery.refetch();
        setMessages((current) => current.map((item) => item.task?.planId === task.planId ? {
          ...item,
          content: task.finalResult?.reply ?? (task.status === 'WAITING_HUMAN' ? 'Zadanie nadal czeka na czynność człowieka.' : task.status === 'WAITING_LOCAL' ? 'Zadanie nadal czeka na lokalne urządzenie.' : task.status === 'FAILED' ? 'Nie udało się wznowić zadania.' : 'Wynik czynności przekazano agentowi. Zadanie zostało wznowione.'),
          response: task.finalResult ?? item.response,
          task,
        } : item));
      },
      onError: () => setHumanActionError('Nie udało się zapisać wyniku czynności. Spróbuj ponownie.')
    });
  };

  useEffect(() => {
    if (conversationMemoryEnabled()) {
      localStorage.setItem(CHAT_KEY, JSON.stringify(messages.slice(-50)));
    }
  }, [messages]);

  useEffect(() => {
    localStorage.setItem(CONTEXT_KEY, JSON.stringify(memory));
  }, [memory]);

  return <AgentShell healthLabel={healthQuery.isLoading ? 'sprawdzam' : healthQuery.data?.status === 'ok' ? 'system online' : 'ograniczona łączność'} healthReady={healthQuery.data?.status === 'ok'}>
    <div className="mx-auto max-w-[1440px] px-5 py-7 md:px-10 md:py-10">
      <div className="mb-8 flex flex-wrap items-end justify-between gap-5 animate-rise">
        <div><div className="font-mono-app text-[10px] uppercase tracking-[0.23em] text-primary">centrum dowodzenia / 01</div><h1 className="mt-2 font-display text-3xl font-semibold tracking-[-0.05em] md:text-4xl">Dzień dobry, Anno<span className="text-accent">.</span></h1><p className="mt-2 text-sm text-muted-foreground">Myśl głośno. Ja zajmę się resztą.</p></div>
        <div className="flex items-center gap-2 rounded-full border border-primary/20 bg-primary/5 px-3.5 py-2 text-[11px] text-primary" data-testid="status-privacy-badge"><LockKeyhole size={14} /> Pamięć pod Twoją kontrolą</div>
      </div>
      <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_300px]">
        <section className="min-w-0 rounded-[26px] border border-border bg-background/50" data-testid="panel-conversation">
          <div className="flex items-center justify-between border-b border-border px-5 py-4 md:px-7"><div className="flex items-center gap-2.5"><MessageSquareText size={16} className="text-primary" /><span className="font-display text-sm font-semibold">Rozmowa bez etykiet</span></div><span className="font-mono-app text-[9px] uppercase tracking-[0.15em] text-muted-foreground">{messages.length} wpis{messages.length === 1 ? '' : 'y'}</span></div>
           <div className="min-h-[410px] space-y-6 px-5 py-7 md:px-9 md:py-9">{messages.map((item) => <MessageBubble item={item} onShowTools={setToolResponse} onHumanDecision={handleHumanDecision} decisionPending={decideTask.isPending} key={item.id} />)}{sendTask.isPending && <MessageSkeleton />}{sendError && <div className="flex items-center gap-2 rounded-xl border border-destructive/20 bg-destructive/5 px-3 py-2.5 text-xs text-destructive" data-testid="text-send-error"><RefreshCw size={14} />{sendError}<button type="button" onClick={() => retryRequest && submit(undefined, retryRequest)} className="ml-auto font-semibold underline" data-testid="button-retry-message">Ponów</button></div>}</div>
          <div className="relative border-t border-border p-4 md:p-5">
            {showFlights && <FlightPanel onClose={() => setShowFlights(false)} onResult={(result) => { setFlightResult(result); setShowFlights(false); }} />}
            {flightResult && <FlightResults result={flightResult} onClose={() => setFlightResult(undefined)} />}
             <form onSubmit={submit} className="rounded-2xl border border-input bg-card p-3 shadow-xs transition-shadow focus-within:border-primary/40 focus-within:shadow-md"><textarea id="agent-composer" value={draft} onChange={(e) => setDraft(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); } }} placeholder="Napisz, co masz na myśli..." rows={2} className="w-full resize-none bg-transparent px-1 text-sm leading-6 outline-none placeholder:text-muted-foreground/65" data-testid="input-agent-message" /><div className="mt-2 flex items-center justify-between"><div className="flex items-center gap-1"><button type="button" onClick={() => setShowFlights(!showFlights)} className={`rounded-lg p-2 transition-colors ${showFlights ? 'bg-primary/10 text-primary' : 'text-muted-foreground hover:bg-muted hover:text-foreground'}`} aria-label="Otwórz wyszukiwarkę lotów" data-testid="button-open-flight-search"><Plane size={16} /></button><button type="button" onClick={() => setShowMemory(!showMemory)} className={`rounded-lg p-2 transition-colors ${showMemory ? 'bg-accent/20 text-accent-foreground' : 'text-muted-foreground hover:bg-muted hover:text-foreground'}`} aria-label="Pokaż używaną pamięć" data-testid="button-open-memory"><LockKeyhole size={16} /></button><span className="ml-2 hidden text-[10px] text-muted-foreground sm:inline">Enter, aby wysłać · Shift + Enter, nowa linia</span></div><button type="submit" disabled={!draft.trim() || sendTask.isPending} className="flex h-9 items-center gap-2 rounded-xl bg-primary px-3.5 py-2 text-xs font-bold text-primary-foreground transition hover:brightness-105 disabled:cursor-not-allowed disabled:opacity-40" data-testid="button-send-message">{sendTask.isPending ? <LoaderCircle size={14} className="animate-spin" /> : <Send size={14} />} Wyślij</button></div></form>
            {showMemory && <div className="mt-3 rounded-xl border border-accent/25 bg-accent/10 px-3.5 py-3 text-[11px] leading-5 text-muted-foreground" data-testid="status-memory-preview"><span className="font-semibold text-accent-foreground">Agent otrzyma:</span> {memory.relevantNotes.length} notatk{memory.relevantNotes.length === 1 ? 'ę' : 'i'}, {memory.preferences.length} preferencj{memory.preferences.length === 1 ? 'ę' : 'i'} i ostatnie wiadomości. <Link href="/settings" className="font-semibold text-accent-foreground underline underline-offset-2" data-testid="link-memory-settings">Zmień zasady</Link></div>}
          </div>
        </section>
         <div className="space-y-5 xl:pt-0"><StatusPanel status={status} loading={statusQuery.isLoading} error={statusQuery.isError} onRetry={() => statusQuery.refetch()} /><HumanActionPanel actions={humanActionsQuery.data ?? []} loading={humanActionsQuery.isLoading} submittingId={completeHumanAction.isPending ? completeHumanAction.variables?.requestId : undefined} onSubmit={handleHumanActionResult} />{humanActionError && <div className="rounded-xl border border-destructive/20 bg-destructive/5 px-3 py-2.5 text-xs text-destructive" data-testid="text-human-action-error">{humanActionError}</div>}<MemoryRail memory={memory} setMemory={setMemory} /></div>
      </div>
      <div className="mt-6 flex flex-wrap items-center gap-2 animate-rise [animation-delay:200ms]"><span className="mr-1 font-mono-app text-[9px] uppercase tracking-[0.15em] text-muted-foreground">szybki start</span>{suggestions.map((suggestion) => <button type="button" key={suggestion} onClick={() => pickSuggestion(suggestion)} className="rounded-full border border-border bg-card px-3.5 py-2 text-xs text-muted-foreground shadow-xs transition hover:-translate-y-0.5 hover:border-primary/35 hover:text-foreground" data-testid={`button-suggestion-${suggestion.slice(0, 10).replaceAll(' ', '-').toLowerCase()}`}>{suggestion}</button>)}</div>
    </div>
    {toolResponse && <ToolDrawer response={toolResponse} onClose={() => setToolResponse(undefined)} />}
  </AgentShell>;
}