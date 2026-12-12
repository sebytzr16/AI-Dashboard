import { useMemo } from 'react';
import { QualityBadge, formatCompact, formatRelativeAge } from '../../components/ui';
import { useDashboard } from '../../store';
import { projectDisplayName } from '../../store/selectors';
import { useNow } from '../settings/useNow';
import { projectSummaries } from './projects';

/** Ages are minute-granular; a 15 s tick keeps "2m ago" honest without a 1 Hz repaint. */
const AGE_TICK_MS = 15_000;

export function ProjectsOverview() {
  const snapshot = useDashboard((state) => state.snapshot);
  const projectId = useDashboard((state) => state.projectId);
  const selectProject = useDashboard((state) => state.selectProject);
  const privacyMode = useDashboard((state) => state.privacyMode);
  const now = useNow(AGE_TICK_MS);
  const projects = useMemo(
    () => (snapshot ? projectSummaries(snapshot) : []),
    [snapshot],
  );

  if (!snapshot || projects.length === 0) return null;

  return (
    <section className="overview-projects" aria-label="Projects">
      <div className="overview-projects-head">
        <h2 className="overview-projects-title">Projects</h2>
        <button
          type="button"
          className="project-filter-all"
          aria-pressed={projectId === null}
          onClick={() => selectProject(null)}
        >
          All projects
        </button>
      </div>
      <ul className="overview-projects-list">
        {projects.map(({ project, liveAgents, lastObservedAt, tokens }) => {
          const name = projectDisplayName(project.id, snapshot.projects, privacyMode);
          const selected = projectId === project.id;
          const age = formatRelativeAge(lastObservedAt, now);
          const tokenText = tokens ? formatCompact(tokens.value) : null;
          return (
            <li key={project.id}>
              <button
                type="button"
                className="project-card"
                aria-pressed={selected}
                onClick={() => selectProject(selected ? null : project.id)}
              >
                <span className="project-card-name truncate">{name}</span>
                <span className="project-card-meta">
                  <span className="project-card-stat">
                    <span className="project-card-value">{liveAgents}</span> live
                  </span>
                  <span className="project-card-stat">
                    last observed{' '}
                    <span
                      className="project-card-value"
                      data-unknown={age ? undefined : 'true'}
                      title={age ? `Last observed ${age} ago` : 'No observation yet'}
                    >
                      {age ? `${age} ago` : '—'}
                    </span>
                  </span>
                  <span className="project-card-stat">
                    session tokens{' '}
                    <span
                      className="project-card-value"
                      data-unknown={tokenText ? undefined : 'true'}
                      title={tokens
                        ? 'Reported token total for the current WorkSession'
                        : 'Token totals are not reported for this project'}
                    >
                      {tokenText ?? '—'}
                    </span>
                    {tokens && tokens.quality !== 'exact' ? (
                      <QualityBadge
                        quality={tokens.quality}
                        {...(tokens.asOf === undefined ? {} : { asOf: tokens.asOf })}
                      />
                    ) : null}
                  </span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
