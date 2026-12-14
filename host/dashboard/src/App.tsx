import { useEffect, useState } from 'react';
import { Campaign, EventLog, Results } from './panels.tsx';
import { Timeline } from './Timeline.tsx';
import { Topology } from './Topology.tsx';
import { useLive } from './useLive.ts';

type Tab = 'live' | 'campaign' | 'report';

const TABS: { id: Tab; label: string }[] = [
  { id: 'live', label: 'Live' },
  { id: 'campaign', label: 'Campaign' },
  { id: 'report', label: 'Report' },
];

/** The tab lives in the URL hash, so that a view can be linked and reloaded. */
function tabFromHash(): Tab {
  const id = window.location.hash.slice(1);
  return TABS.some((t) => t.id === id) ? (id as Tab) : 'live';
}

export function App() {
  const live = useLive();
  const [tab, setTabState] = useState<Tab>(tabFromHash);
  const setTab = (next: Tab): void => {
    window.location.hash = next === 'live' ? '' : next;
    setTabState(next);
  };
  useEffect(() => {
    const onHash = (): void => setTabState(tabFromHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  const { state, error, clearError } = live;

  useEffect(() => {
    if (error === null) {
      return undefined;
    }
    const timer = setTimeout(clearError, 6000);
    return () => clearTimeout(timer);
  }, [error, clearError]);

  if (state === null) {
    return (
      <div className="splash">
        <div className="brand">FaultLine</div>
        <p>{live.connection === 'closed' ? 'Cannot reach the FaultLine server. Is "faultline serve" still running?' : 'Connecting…'}</p>
      </div>
    );
  }

  const simulator = state.mode === 'simulator';
  const busy = state.busy !== null;
  const unhealthy = state.components.filter((c) => !c.healthy).length;

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">FaultLine</div>
        <nav className="tabs">
          {TABS.map((t) => (
            <button key={t.id} className={tab === t.id ? 'active' : ''} onClick={() => setTab(t.id)}>
              {t.label}
              {t.id === 'report' && state.results.length > 0 && <span className="count">{state.results.length}</span>}
            </button>
          ))}
        </nav>
        <div className="spacer" />
        {state.busy !== null && <span className="chip busy">{state.busy}&hellip;</span>}
        <span className="chip">system <b>{state.system}</b></span>
        <span className={`chip ${simulator ? 'sim' : ''}`}>
          {simulator ? 'SIMULATOR' : <>{state.target.os} {state.target.release} &middot; {state.target.machine} &middot; agent {state.agent.version}</>}
        </span>
        <span className={`chip conn ${live.connection}`}><i />{live.connection === 'open' ? 'connected' : live.connection}</span>
      </header>

      {simulator && (
        <div className="banner">
          Development mode: a built-in simulator is answering instead of a QNX target. Every number on this page is
          invented and must not be used as a measurement.
        </div>
      )}
      {error !== null && (
        <div className="toast" role="alert" onClick={clearError}>
          {error}
        </div>
      )}

      {tab === 'live' && (
        <main className="live">
          <section className="card topo-card">
            <div className="card-head">
              <div>
                <h2>System topology</h2>
                <p className="muted">
                  {unhealthy === 0 ? 'All components healthy.' : `${unhealthy} component${unhealthy > 1 ? 's' : ''} down.`} Arrows point
                  from a component to what it depends on.
                </p>
              </div>
              <button
                className="btn"
                disabled={busy}
                title="Busy threads on every CPU for 200 ms at priority 33: above the control loop, below the agent and the supervisor"
                onClick={() => live.inject({ kind: 'cpu-starve', target: 'cpu', priority: 33, duration_ms: 200 })}
              >
                Starve CPU 200 ms
              </button>
            </div>
            <div className="topo-wrap">
              <Topology components={state.components} periodMs={state.period_ms} busy={busy} onInject={live.inject} />
            </div>
          </section>

          <section className="card log-card">
            <div className="card-head">
              <h2>Events</h2>
              <span className="muted small">target clock, seconds</span>
            </div>
            <EventLog entries={state.log} />
          </section>

          <section className="card time-card">
            <div className="card-head">
              <h2>Control loop timeline</h2>
              <span className="muted small">last 60 s &middot; sampled every 100 ms</span>
            </div>
            <Timeline
              samples={state.samples}
              markers={state.markers}
              periodMs={state.period_ms}
              hasLoop={state.components.some((c) => c.control_loop)}
            />
          </section>
        </main>
      )}

      {tab === 'campaign' && (
        <main className="page">
          <Campaign campaign={state.campaign} busy={state.busy} onRun={() => live.runCampaign(200)} />
        </main>
      )}

      {tab === 'report' && (
        <main className="page">
          <Results results={state.results} />
        </main>
      )}
    </div>
  );
}
