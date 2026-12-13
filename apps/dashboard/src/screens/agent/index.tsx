import { ArrowLeft, Bot, Users } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import type { AgentInstance } from '@aidash/contracts';
import { useDashboard } from '../../store';
import { maskAgentName } from '../../store/privacy';
import { agentIntegrationId, agentRole } from '../../store/selectors';
import { agentPseudonymIndex, buildPseudonymIndex, groupPseudonymIndex } from '../../lib/pseudonyms';
import { AgentRoleTag, EmptyState, formatRelativeAge, Panel, StatusChip, Tag } from '../../components/ui';
import { navigate } from '../../app/router';
import { useNow } from '../settings/useNow';
import { AgentsSidebar } from './AgentsSidebar';
import { ChatTab } from './ChatTab';
import { EventsTab } from './EventsTab';
import { GitTab } from './GitTab';
import { LogsTab } from './LogsTab';
import { OverviewTab } from './OverviewTab';
import { ResourcesTab } from './ResourcesTab';
import { TaskTab } from './TaskTab';
import {
  AGENT_TABS, busyCount, childAgents, groupMembers, parseTab, readTabFromLocation, toolLabel, writeTabToLocation,
} from './helpers';
import type { AgentTab } from './helpers';
import './agent.css';

const EMPTY_AGENTS: readonly AgentInstance[] = [];

function ObservedStatus({ agent }: { agent: AgentInstance }) {
  const lastEventAt = agent.liveness?.lastEventAt;
  const status = agent.effectiveStatus ?? agent.status;
  const now = useNow(lastEventAt && !['completed', 'failed', 'cancelled'].includes(status) ? 1_000 : null);
  const age = lastEventAt && Date.parse(lastEventAt) <= now ? formatRelativeAge(lastEventAt, now) : null;
  return <StatusChip status={status} {...(age ? { title: `Last observation ${age} ago` } : {})} />;
}

function TabUnavailable({ label }: { label: string }) {
  return (
    <Panel title={label}>
      <EmptyState
        title="Not available for this group"
        description="Open an individual agent from the list to inspect this tab."
      />
    </Panel>
  );
}

export function Agent({ agentId }: { agentId: string }) {
  const snapshot = useDashboard((state) => state.snapshot);
  const privacyMode = useDashboard((state) => state.privacyMode);
  const agentRoles = useDashboard((state) => state.agentRoles);
  const [tab, setTab] = useState<AgentTab>(() => readTabFromLocation());
  const tabRefs = useRef<ReadonlyMap<AgentTab, HTMLButtonElement | null>>(new Map());

  useEffect(() => {
    setTab(readTabFromLocation());
  }, [agentId]);

  useEffect(() => {
    const sync = (): void => setTab(parseTab(
      typeof window === 'undefined' ? null : new URLSearchParams(window.location.search).get('tab'),
    ));
    window.addEventListener('popstate', sync);
    return () => window.removeEventListener('popstate', sync);
  }, []);

  const agents = snapshot?.agents ?? EMPTY_AGENTS;
  const agent = agents.find((candidate) => candidate.id === agentId) ?? null;
  const group = agent ? null : snapshot?.groups.find((candidate) => candidate.id === agentId) ?? null;
  const pseudonyms = useMemo(() => buildPseudonymIndex(snapshot), [snapshot]);
  const members = group ? groupMembers(snapshot, group) : agent ? childAgents(snapshot, agent.id) : [];

  function onTabKeyDown(event: ReactKeyboardEvent, current: AgentTab): void {
    const index = AGENT_TABS.findIndex((item) => item.id === current);
    let nextIndex: number | null = null;
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % AGENT_TABS.length;
    else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + AGENT_TABS.length) % AGENT_TABS.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = AGENT_TABS.length - 1;
    else return;
    event.preventDefault();
    const next = AGENT_TABS[nextIndex];
    if (!next) return;
    selectTab(next.id);
    tabRefs.current.get(next.id)?.focus();
  }

  function selectTab(next: AgentTab): void {
    setTab(next);
    writeTabToLocation(agentId, next);
  }

  if (!agent && !group) {
    return (
      <div className="page">
        <EmptyState
          title="Agent unavailable"
          description="This agent is not part of the active WorkSession. It may have been observed in a previous session that was deleted."
          action={<a className="btn" href="/overview">Back to overview</a>}
        />
      </div>
    );
  }

  const name = agent
    ? maskAgentName(agent.name, agentPseudonymIndex(pseudonyms, agent.id), privacyMode)
    : maskAgentName(group?.name ?? 'Agent group', groupPseudonymIndex(pseudonyms, group?.id), privacyMode);
  const tool = agent && snapshot ? toolLabel(snapshot, agent) : 'Agent group';
  const role = agent?.role ?? agent?.model ?? agent?.provider ?? `${members.length} agents`;
  const roleLabel = agent && agentRoles ? agentRole(agent, agentIntegrationId(snapshot, agent), { agentRoles }) : null;
  const groupBusy = busyCount(members);
  const active = agent ?? null;

  return (
    <div className="page dr-page">
      <a
        className="btn dr-back"
        href="/overview"
        onClick={(event) => {
          if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          event.preventDefault();
          navigate('/overview');
        }}
      >
        <ArrowLeft size={15} aria-hidden="true" /> All agents
      </a>

      <div className="dr-layout">
        <aside className="dr-sidebar" aria-label="Agent list">
          <AgentsSidebar activeId={agentId} />
        </aside>

        <div className="dr-main">
          <header className="dr-header">
            <span className="dr-avatar" aria-hidden="true">
              {group ? <Users size={22} /> : <Bot size={22} />}
            </span>
            <div className="dr-identity">
              <div className="dr-name-row">
                <h1 className="dr-name">{name}</h1>
                {roleLabel ? <AgentRoleTag role={roleLabel} title={`${roleLabel} role`} /> : null}
              </div>
              <span className="dr-subtitle">
                {tool} • {role}
              </span>
            </div>
            <div className="dr-header-status">
              {active ? (
                <ObservedStatus agent={active} />
              ) : (
                <Tag tone={groupBusy > 0 ? 'mint' : 'neutral'}>
                  {groupBusy} subagents active
                </Tag>
              )}
              {group ? <span className="xs faint">{members.length} agents in group</span> : null}
            </div>
          </header>

          <div className="dr-tabs" role="tablist" aria-label="Agent detail tabs">
            {AGENT_TABS.map((item) => (
              <button
                key={item.id}
                type="button"
                role="tab"
                id={`dr-tab-${item.id}`}
                aria-selected={tab === item.id}
                aria-controls={tab === item.id ? `dr-panel-` + item.id : undefined}
                tabIndex={tab === item.id ? 0 : -1}
                ref={(node) => {
                  const refs = new Map(tabRefs.current);
                  if (node) refs.set(item.id, node); else refs.delete(item.id);
                  tabRefs.current = refs;
                }}
                onKeyDown={(event) => onTabKeyDown(event, item.id)}
                className="dr-tab"
                onClick={() => selectTab(item.id)}
              >
                {item.label}
              </button>
            ))}
          </div>

          <div id={`dr-panel-${tab}`} role="tabpanel" aria-labelledby={`dr-tab-${tab}`} className="dr-panel">
            {tab === 'overview' ? <OverviewTab agent={active} group={group} members={members} /> : null}
            {tab === 'task' ? (active ? <TaskTab agent={active} /> : <TabUnavailable label="Task" />) : null}
            {tab === 'git' ? (active ? <GitTab agent={active} /> : <TabUnavailable label="Git" />) : null}
            {tab === 'logs' ? (active ? <LogsTab agentId={active.id} /> : <TabUnavailable label="Logs" />) : null}
            {tab === 'resources' ? (active ? <ResourcesTab agentId={active.id} /> : <TabUnavailable label="Resources" />) : null}
            {tab === 'events' ? (
              <EventsTab
                agentId={agentId}
                {...(group ? { memberIds: members.map((member) => member.id) } : {})}
              />
            ) : null}
            {tab === 'chat' ? (active ? <ChatTab agentId={active.id} /> : <TabUnavailable label="Chat" />) : null}
          </div>

          <p className="xs faint dr-readonly-note">
            This dashboard is read-only. It never sends prompts or commands to agent tools.
          </p>
        </div>
      </div>
    </div>
  );
}
