import { groupTeams, type Seat, type TeamGroup } from "../server/team1";

export const UNASSIGNED_PROJECT_KEY = "__unassigned__";
export const UNASSIGNED_PROJECT_LABEL = "Unassigned";

export type ProjectTeamItem = TeamGroup & {
  project: string | null;
  projectKey: string;
  isOrchestrator: boolean;
  label: string;
  waitingTotal: number;
};

export type ProjectGroup = {
  key: string;
  project: string | null;
  label: string;
  orchestrator: string | null;
  unassigned: boolean;
  teams: ProjectTeamItem[];
};

export function projectKey(project: string | null): string {
  return project ?? UNASSIGNED_PROJECT_KEY;
}

export function projectLabel(project: string | null): string {
  return project ?? UNASSIGNED_PROJECT_LABEL;
}

export function formatProjectTeamLabel(
  team: Pick<ProjectTeamItem, "team" | "machine" | "project" | "isOrchestrator">,
): string {
  if (team.isOrchestrator && team.project !== null) {
    return team.project;
  }
  return team.team;
}

function resolveProjectOrchestrator(
  unassigned: boolean,
  teams: readonly ProjectTeamItem[],
): string | null {
  if (unassigned) return null;
  const values = new Set<string>();
  for (const team of teams) {
    for (const seat of team.seats) {
      if (seat.projectOrchestrator !== null) {
        values.add(seat.projectOrchestrator);
      }
    }
  }
  if (values.size !== 1) return null;
  const [candidate] = values;
  return candidate !== undefined && teams.some(team => team.team === candidate) ? candidate : null;
}

export function groupProjects(seats: readonly Seat[]): ProjectGroup[] {
  const teamGroups = groupTeams(seats);
  const byProject = new Map<string, ProjectGroup>();

  for (const group of teamGroups) {
    const project = group.seats.find(seat => seat.project !== null)?.project ?? null;
    const key = projectKey(project);
    const unassigned = project === null;
    let entry = byProject.get(key);
    if (!entry) {
      entry = {
        key,
        project,
        label: projectLabel(project),
        orchestrator: null,
        unassigned,
        teams: [],
      };
      byProject.set(key, entry);
    }
    const waitingTotal = group.seats.reduce((sum, seat) => sum + seat.waiting, 0);
    entry.teams.push({
      ...group,
      project,
      projectKey: key,
      isOrchestrator: false,
      label: group.team,
      waitingTotal,
    });
  }

  for (const entry of byProject.values()) {
    const orchestrator = resolveProjectOrchestrator(entry.unassigned, entry.teams);
    entry.orchestrator = orchestrator;
    for (const team of entry.teams) {
      team.isOrchestrator = orchestrator !== null && team.team === orchestrator;
      team.label = formatProjectTeamLabel(team);
    }
    entry.teams.sort((a, b) => {
      if (a.isOrchestrator !== b.isOrchestrator) return a.isOrchestrator ? -1 : 1;
      const byName = a.team.localeCompare(b.team);
      if (byName !== 0) return byName;
      return a.machine.localeCompare(b.machine);
    });
  }

  return [...byProject.values()].sort((a, b) => {
    if (a.unassigned !== b.unassigned) return a.unassigned ? 1 : -1;
    return a.label.localeCompare(b.label);
  });
}

export function filterProjects(
  groups: readonly ProjectGroup[],
  query: string,
): ProjectGroup[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...groups];
  const filtered: ProjectGroup[] = [];
  for (const group of groups) {
    if (group.label.toLowerCase().includes(needle)) {
      filtered.push(group);
      continue;
    }
    const matchingTeams = group.teams.filter(team =>
      team.label.toLowerCase().includes(needle) ||
      team.team.toLowerCase().includes(needle) ||
      team.machine.toLowerCase().includes(needle),
    );
    if (matchingTeams.length > 0) {
      filtered.push({ ...group, teams: matchingTeams });
    }
  }
  return filtered;
}
