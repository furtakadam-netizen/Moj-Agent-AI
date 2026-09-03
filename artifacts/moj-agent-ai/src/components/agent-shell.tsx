import { Link, useLocation } from 'wouter';
import { Activity, BrainCircuit, ChevronRight, Command, LockKeyhole, Menu, Settings2, X } from 'lucide-react';
import { useState } from 'react';
import type { ReactNode } from 'react';

type AgentShellProps = { children: ReactNode; healthLabel?: string; healthReady?: boolean };

export function AgentMark({ small = false }: { small?: boolean }) {
  return (
    <div className={small ? 'relative flex h-8 w-8 items-center justify-center rounded-[11px] bg-primary text-primary-foreground' : 'relative flex h-10 w-10 items-center justify-center rounded-[14px] bg-primary text-primary-foreground shadow-sm'}>
      <div className="absolute h-4 w-4 rounded-full border-2 border-current opacity-80" />
      <div className="h-1.5 w-1.5 rounded-full bg-accent" />
    </div>
  );
}

export function AgentShell({ children, healthLabel = 'sprawdzam', healthReady }: AgentShellProps) {
  const [location] = useLocation();
  const [mobileOpen, setMobileOpen] = useState(false);
  const isSettings = location === '/settings';
  return (
    <div className="noise-layer min-h-[100dvh] bg-background text-foreground">
      <aside className={`fixed inset-y-0 left-0 z-30 flex w-[264px] flex-col border-r border-sidebar-border bg-sidebar px-5 py-6 text-sidebar-foreground transition-transform duration-300 md:translate-x-0 ${mobileOpen ? 'translate-x-0' : '-translate-x-full'}`}>
        <div className="flex items-center justify-between">
          <Link href="/" className="flex items-center gap-3" data-testid="link-home-brand">
            <AgentMark small />
            <div>
              <div className="font-display text-[17px] font-semibold tracking-tight">Mój Agent</div>
              <div className="font-mono-app mt-0.5 text-[9px] uppercase tracking-[0.22em] text-sidebar-foreground/45">prywatny kokpit</div>
            </div>
          </Link>
          <button type="button" onClick={() => setMobileOpen(false)} className="rounded-lg p-2 text-sidebar-foreground/55 hover:bg-sidebar-accent hover:text-sidebar-foreground md:hidden" aria-label="Zamknij menu" data-testid="button-close-menu">
            <X size={17} />
          </button>
        </div>

        <div className="mt-12">
          <div className="mb-3 flex items-center justify-between px-2">
            <span className="font-mono-app text-[9px] uppercase tracking-[0.2em] text-sidebar-foreground/38">przestrzeń</span>
            <span className="font-mono-app text-[9px] text-sidebar-foreground/35">01</span>
          </div>
          <nav className="space-y-1">
            <Link href="/" onClick={() => setMobileOpen(false)} className={`group flex items-center gap-3 rounded-xl px-3 py-3 text-sm transition-colors ${!isSettings ? 'bg-sidebar-accent text-sidebar-foreground' : 'text-sidebar-foreground/60 hover:bg-sidebar-accent/70 hover:text-sidebar-foreground'}`} data-testid="link-workspace">
              <BrainCircuit size={17} className={!isSettings ? 'text-sidebar-primary' : ''} />
              <span>Rozmowa</span>
              {!isSettings && <ChevronRight size={14} className="ml-auto text-sidebar-foreground/35" />}
            </Link>
            <Link href="/settings" onClick={() => setMobileOpen(false)} className={`group flex items-center gap-3 rounded-xl px-3 py-3 text-sm transition-colors ${isSettings ? 'bg-sidebar-accent text-sidebar-foreground' : 'text-sidebar-foreground/60 hover:bg-sidebar-accent/70 hover:text-sidebar-foreground'}`} data-testid="link-settings">
              <Settings2 size={17} className={isSettings ? 'text-sidebar-primary' : ''} />
              <span>Ustawienia pamięci</span>
              {isSettings && <ChevronRight size={14} className="ml-auto text-sidebar-foreground/35" />}
            </Link>
          </nav>
        </div>

        <div className="mt-auto">
          <div className="mb-4 rounded-2xl border border-sidebar-border bg-sidebar-accent/50 p-4">
            <div className="flex items-center gap-2 text-[11px] font-semibold">
              <LockKeyhole size={14} className="text-sidebar-primary" />
              <span>Tryb prywatny</span>
            </div>
            <p className="mt-2 text-[11px] leading-relaxed text-sidebar-foreground/50">Pamięć jest selektywnie przekazywana agentowi. Ty decydujesz, co widzi.</p>
            <Link href="/settings" className="mt-3 inline-flex items-center gap-1.5 text-[11px] font-semibold text-sidebar-primary hover:text-sidebar-foreground" data-testid="link-privacy-card">Zarządzaj pamięcią <ChevronRight size={13} /></Link>
          </div>
          <div className="flex items-center justify-between border-t border-sidebar-border pt-4">
            <div className="flex items-center gap-2.5">
              <div className="flex h-7 w-7 items-center justify-center rounded-full bg-sidebar-primary/15 font-mono-app text-[10px] text-sidebar-primary">AK</div>
              <span className="text-xs text-sidebar-foreground/65">Anna Kowalska</span>
            </div>
            <span className="h-2 w-2 rounded-full bg-sidebar-primary" title="Lokalnie aktywny" />
          </div>
        </div>
      </aside>

      {mobileOpen && <button type="button" className="fixed inset-0 z-20 bg-foreground/20 md:hidden" onClick={() => setMobileOpen(false)} aria-label="Zamknij menu" data-testid="button-overlay-menu" />}
      <main className="min-h-[100dvh] md:pl-[264px]">
        <header className="sticky top-0 z-10 flex h-[74px] items-center justify-between border-b border-border/70 bg-background/90 px-5 backdrop-blur-xl md:px-10">
          <div className="flex items-center gap-3">
            <button type="button" onClick={() => setMobileOpen(true)} className="rounded-xl p-2 hover:bg-muted md:hidden" aria-label="Otwórz menu" data-testid="button-open-menu"><Menu size={20} /></button>
            <div className="hidden items-center gap-2 text-[11px] text-muted-foreground sm:flex"><Command size={13} /><span className="font-mono-app">przestrzeń osobista</span><ChevronRight size={13} /><span className="text-foreground">{isSettings ? 'ustawienia' : 'rozmowa'}</span></div>
            <div className="sm:hidden"><AgentMark small /></div>
          </div>
          <div className="flex items-center gap-4">
            <div className="hidden items-center gap-2 text-[10px] text-muted-foreground sm:flex" data-testid="status-health">
              <span className={`h-1.5 w-1.5 rounded-full ${healthReady ? 'bg-primary' : 'bg-accent animate-breathe'}`} />
              <span className="font-mono-app uppercase tracking-[0.12em]">{healthLabel}</span>
            </div>
            <Link href="/settings" className={`rounded-xl p-2.5 transition-colors ${isSettings ? 'bg-muted text-primary' : 'text-muted-foreground hover:bg-muted hover:text-foreground'}`} aria-label="Ustawienia" data-testid="link-header-settings"><Settings2 size={18} /></Link>
          </div>
        </header>
        {children}
      </main>
    </div>
  );
}