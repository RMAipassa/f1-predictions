type EspnCompetitor = {
  order?: number;
  athlete?: { fullName?: string; displayName?: string };
};

type EspnSession = {
  date?: string;
  type?: { abbreviation?: string };
  status?: { type?: { completed?: boolean } };
  competitors?: EspnCompetitor[];
};

type Driver = { driver_id: string; given_name: string | null; family_name: string | null };

export async function fetchEspnSessions(seasonYear: number): Promise<EspnSession[]> {
  const url = `https://site.api.espn.com/apis/site/v2/sports/racing/f1/scoreboard?dates=${seasonYear}&limit=100`;
  const res = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`ESPN F1 scoreboard returned HTTP ${res.status}`);
  const body = (await res.json()) as { events?: Array<{ competitions?: EspnSession[] }> };
  if (!Array.isArray(body?.events)) throw new Error('ESPN F1 scoreboard has no events list');
  return body.events.flatMap((event) => event.competitions ?? []);
}

function normalizeName(name: string) {
  return name.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}]+/gu, ' ').trim();
}

function findDriverId(name: string, drivers: Driver[]) {
  const normalized = normalizeName(name);
  const exactMatches = drivers.filter((d) => normalizeName(`${d.given_name ?? ''} ${d.family_name ?? ''}`) === normalized);
  if (exactMatches.length === 1) return exactMatches[0].driver_id;

  // For example ESPN lists Kimi Antonelli and Jolpica lists Andrea Kimi Antonelli.
  const shortMatches = drivers.filter((d) => {
    const family = normalizeName(d.family_name ?? '');
    if (!family || !normalized.endsWith(` ${family}`)) return false;
    const given = normalized.slice(0, -(family.length + 1));
    return normalizeName(d.given_name ?? '').split(' ').includes(given);
  });
  return shortMatches.length === 1 ? shortMatches[0].driver_id : null;
}

export function getEspnClassification(
  sessions: EspnSession[],
  kind: 'Qual' | 'Race',
  scheduledStart: string | null,
  drivers: Driver[]
) {
  const start = Date.parse(scheduledStart ?? '');
  if (!Number.isFinite(start)) return null;

  // Match by session type and scheduled time, not by a potentially different round number.
  const matches = sessions.filter(
    (s) => s.type?.abbreviation === kind && Math.abs(Date.parse(s.date ?? '') - start) <= 2 * 60 * 60 * 1000
  );
  const session = matches.length === 1 ? matches[0] : null;
  if (session?.status?.type?.completed !== true) return null;

  const positions = kind === 'Qual' ? [1] : [1, 2, 3];
  const ids = positions.map((position) => {
    const entries = session.competitors?.filter((c) => c.order === position) ?? [];
    const athlete = entries.length === 1 ? entries[0].athlete : null;
    const name = athlete?.fullName ?? athlete?.displayName;
    return name ? findDriverId(name, drivers) : null;
  });
  if (ids.some((id) => !id) || new Set(ids).size !== ids.length) {
    throw new Error(`Could not match ESPN's ${kind} classification to local drivers for ${scheduledStart}`);
  }
  return { ids, raw: session };
}
