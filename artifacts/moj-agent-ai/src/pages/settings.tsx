import { useEffect, useState } from 'react';
import { Check, Database, EyeOff, LockKeyhole, RotateCcw, ShieldCheck, Trash2 } from 'lucide-react';
import { AgentShell } from '@/components/agent-shell';

const MEMORY_KEY = 'moj-agent-memory';
const CONTEXT_KEY = 'moj-agent-context';

export default function Settings() {
  const [rememberPreferences, setRememberPreferences] = useState(true);
  const [rememberConversation, setRememberConversation] = useState(false);
  const [projects, setProjects] = useState<string[]>([]);
  const [newProject, setNewProject] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    const raw = localStorage.getItem(MEMORY_KEY);
    if (raw) {
      const saved = JSON.parse(raw) as { preferences?: boolean; conversation?: boolean };
      setRememberPreferences(saved.preferences ?? true);
      setRememberConversation(saved.conversation ?? false);
    }
    try {
      const context = localStorage.getItem(CONTEXT_KEY);
      if (context) setProjects((JSON.parse(context) as { projects?: string[] }).projects ?? []);
    } catch {
      setProjects([]);
    }
  }, []);

  const persist = (preferences: boolean, conversation: boolean) => {
    localStorage.setItem(MEMORY_KEY, JSON.stringify({ preferences, conversation }));
  };
  const toggle = (type: 'preferences' | 'conversation') => {
    const nextPreferences = type === 'preferences' ? !rememberPreferences : rememberPreferences;
    const nextConversation = type === 'conversation' ? !rememberConversation : rememberConversation;
    setRememberPreferences(nextPreferences);
    setRememberConversation(nextConversation);
    persist(nextPreferences, nextConversation);
    setNotice('Zapisano lokalnie');
    window.setTimeout(() => setNotice(''), 2200);
  };
  const clearData = () => {
    localStorage.removeItem(MEMORY_KEY);
    localStorage.removeItem('moj-agent-drafts');
    localStorage.removeItem('moj-agent-chat');
    localStorage.removeItem(CONTEXT_KEY);
    setRememberPreferences(true);
    setRememberConversation(false);
    setProjects([]);
    setNotice('Dane lokalne zostały wyczyszczone');
    window.setTimeout(() => setNotice(''), 2600);
  };
  const addProject = () => {
    const clean = newProject.trim();
    if (!clean || projects.includes(clean)) return;
    const next = [...projects, clean];
    setProjects(next);
    setNewProject('');
    const current = JSON.parse(localStorage.getItem(CONTEXT_KEY) ?? '{}') as Record<string, unknown>;
    localStorage.setItem(CONTEXT_KEY, JSON.stringify({ ...current, projects: next }));
    setNotice('Projekt zapisany lokalnie');
    window.setTimeout(() => setNotice(''), 2200);
  };
  const removeProject = (project: string) => {
    const next = projects.filter((item) => item !== project);
    setProjects(next);
    const current = JSON.parse(localStorage.getItem(CONTEXT_KEY) ?? '{}') as Record<string, unknown>;
    localStorage.setItem(CONTEXT_KEY, JSON.stringify({ ...current, projects: next }));
  };

  return (
    <AgentShell healthLabel="lokalnie">
      <div className="mx-auto max-w-[1120px] px-5 py-8 md:px-10 md:py-12">
        <div className="animate-rise max-w-2xl">
          <div className="font-mono-app text-[10px] uppercase tracking-[0.22em] text-primary">kontrola prywatności / 02</div>
          <h1 className="mt-3 font-display text-4xl font-semibold tracking-[-0.045em] md:text-5xl">Twoja pamięć,<br /><span className="text-primary">twoje zasady.</span></h1>
          <p className="mt-5 max-w-xl text-sm leading-7 text-muted-foreground">Mój Agent nie potrzebuje całej Twojej historii. Wybiera tylko ten kontekst, który wskażesz — a ustawienia poniżej pozostają na tym urządzeniu.</p>
        </div>
        <div className="mt-10 grid gap-5 lg:grid-cols-[1.35fr_.85fr]">
          <section className="animate-rise rounded-[24px] border border-border bg-card p-6 shadow-sm [animation-delay:100ms] md:p-8">
            <div className="flex items-start justify-between gap-4 border-b border-border pb-6">
              <div className="flex gap-4"><div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-primary/10 text-primary"><ShieldCheck size={22} /></div><div><h2 className="font-display text-xl font-semibold">Co zostaje na urządzeniu</h2><p className="mt-1 text-xs leading-5 text-muted-foreground">Te dane nigdy nie są wysyłane automatycznie.</p></div></div>
              <span className="rounded-full bg-primary/10 px-2.5 py-1 font-mono-app text-[9px] uppercase tracking-wider text-primary">lokalne</span>
            </div>
            <div className="divide-y divide-border">
              {[
                ['Preferencje i wybory', 'Sposób pracy, język i drobne ustalenia', rememberPreferences, 'preferences'],
                ['Szkice rozmów', 'Niedokończone wiadomości zapisane w przeglądarce', rememberConversation, 'conversation'],
              ].map(([title, detail, active, type]) => (
                <div className="flex items-center justify-between gap-5 py-5" key={title as string}>
                  <div className="flex items-start gap-3"><Database size={17} className="mt-0.5 shrink-0 text-muted-foreground" /><div><p className="text-sm font-semibold">{title as string}</p><p className="mt-1 text-xs leading-5 text-muted-foreground">{detail as string}</p></div></div>
                  <button type="button" onClick={() => toggle(type as 'preferences' | 'conversation')} className={`relative h-7 w-12 shrink-0 rounded-full p-1 transition-colors ${active ? 'bg-primary' : 'bg-muted-foreground/25'}`} aria-label={`Przełącz ${title as string}`} data-testid={`button-toggle-${type}`}>
                    <span className={`block h-5 w-5 rounded-full bg-card shadow-sm transition-transform ${active ? 'translate-x-5' : 'translate-x-0'}`} />
                  </button>
                </div>
              ))}
            </div>
            <div className="mt-6 border-t border-border pt-6">
              <div className="flex items-start gap-3">
                <Database size={17} className="mt-0.5 shrink-0 text-muted-foreground" />
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-semibold">Projekty i konteksty</p>
                  <p className="mt-1 text-xs leading-5 text-muted-foreground">Nazwy projektów są przechowywane wyłącznie w tej przeglądarce.</p>
                  <div className="mt-3 flex gap-2">
                    <input value={newProject} onChange={(event) => setNewProject(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter') addProject(); }} placeholder="np. Remont mieszkania" className="min-w-0 flex-1 rounded-xl border border-input bg-background px-3 py-2 text-xs outline-none focus:border-primary" data-testid="input-new-project" />
                    <button type="button" onClick={addProject} className="rounded-xl bg-primary px-3 py-2 text-xs font-bold text-primary-foreground" data-testid="button-add-project">Dodaj</button>
                  </div>
                  {projects.length > 0 && <div className="mt-3 flex flex-wrap gap-2">{projects.map((project) => <span key={project} className="inline-flex items-center gap-1.5 rounded-full bg-muted px-2.5 py-1.5 text-[11px]">{project}<button type="button" onClick={() => removeProject(project)} aria-label={`Usuń projekt ${project}`} className="text-muted-foreground hover:text-destructive"><Trash2 size={11} /></button></span>)}</div>}
                </div>
              </div>
            </div>
          </section>
          <div className="space-y-5">
            <section className="animate-rise rounded-[24px] bg-sidebar p-6 text-sidebar-foreground shadow-md [animation-delay:180ms]">
              <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-sidebar-primary/15 text-sidebar-primary"><LockKeyhole size={21} /></div>
              <h2 className="mt-5 font-display text-xl font-semibold">Zasada ograniczonego kontekstu</h2>
              <p className="mt-3 text-sm leading-6 text-sidebar-foreground/60">Każda wiadomość dostaje tylko wybrane notatki, preferencje i kilka ostatnich wypowiedzi. Agent nie ma dostępu do „pełnej pamięci”.</p>
              <div className="mt-6 border-t border-sidebar-border pt-4 font-mono-app text-[10px] uppercase tracking-[0.15em] text-sidebar-primary">Twoja kontrola · zawsze</div>
            </section>
            <section className="animate-rise rounded-[24px] border border-destructive/20 bg-destructive/5 p-6 [animation-delay:260ms]">
              <div className="flex items-center gap-2 text-destructive"><EyeOff size={16} /><h2 className="text-sm font-bold">Strefa czyszczenia</h2></div>
              <p className="mt-3 text-xs leading-5 text-muted-foreground">Usuń preferencje i szkice z tej przeglądarki. Nie wpływa to na konto ani serwerowe integracje.</p>
              <button type="button" onClick={clearData} className="mt-5 inline-flex items-center gap-2 rounded-xl border border-destructive/25 px-3.5 py-2.5 text-xs font-semibold text-destructive transition-colors hover:bg-destructive hover:text-destructive-foreground" data-testid="button-clear-local-data"><Trash2 size={14} /> Wyczyść dane lokalne</button>
            </section>
          </div>
        </div>
        <div className={`fixed bottom-6 left-1/2 z-30 flex -translate-x-1/2 items-center gap-2 rounded-full bg-sidebar px-4 py-2.5 text-xs text-sidebar-foreground shadow-lg transition-all duration-300 ${notice ? 'translate-y-0 opacity-100' : 'pointer-events-none translate-y-3 opacity-0'}`} data-testid="status-settings-notice"><Check size={14} className="text-sidebar-primary" />{notice}</div>
        <div className="mt-8 flex items-center gap-2 text-[10px] text-muted-foreground"><RotateCcw size={13} /> Zmiany obowiązują od razu i są zapisane wyłącznie w tej przeglądarce.</div>
      </div>
    </AgentShell>
  );
}