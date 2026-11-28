import { db } from '@/lib/db';
import {
  F1ApiError,
  fetchSeasonCalendar,
  fetchSeasonConstructors,
  fetchSeasonDrivers,
  fetchQualifyingPoleDriverId,
  fetchRacePodiumDriverIds,
  fetchOpenF1SprintQualiPoleDriverNumber,
  fetchSprintGridPoleDriverId,
  fetchSprintPodiumDriverIds,
  fetchSprintPoleDriverId,
} from '@/lib/f1/ergast';
import { publishEvent } from '@/lib/events';

function nowIso() {
  return new Date().toISOString();
}

export async function syncSeasonData(seasonYear: number) {
  db().prepare('insert or ignore into seasons (year) values (?)').run(seasonYear);

  const [races, drivers, constructors] = await Promise.all([
    fetchSeasonCalendar(seasonYear),
    fetchSeasonDrivers(seasonYear),
    fetchSeasonConstructors(seasonYear),
  ]);

  const upsertRace = db().prepare(
    `insert into races (season_year, round, name, circuit_name, quali_start, sprint_quali_start, sprint_race_start, race_start)
     values (@season_year, @round, @name, @circuit_name, @quali_start, @sprint_quali_start, @sprint_race_start, @race_start)
     on conflict (season_year, round) do update set
       name=excluded.name,
       circuit_name=excluded.circuit_name,
       quali_start=excluded.quali_start,
       sprint_quali_start=excluded.sprint_quali_start,
       sprint_race_start=excluded.sprint_race_start,
       race_start=excluded.race_start`
  );
  const upsertDriver = db().prepare(
    `insert into drivers (driver_id, code, given_name, family_name, permanent_number)
     values (@driver_id, @code, @given_name, @family_name, @permanent_number)
     on conflict (driver_id) do update set
       code=excluded.code,
       given_name=excluded.given_name,
       family_name=excluded.family_name,
       permanent_number=excluded.permanent_number`
  );
  const upsertConstructor = db().prepare(
    `insert into constructors (constructor_id, name)
     values (@constructor_id, @name)
     on conflict (constructor_id) do update set name=excluded.name`
  );

  const tx = db().transaction(() => {
    for (const r of races) upsertRace.run(r);
    for (const d of drivers) upsertDriver.run(d);
    for (const c of constructors) upsertConstructor.run(c);
  });
  tx();

  publishEvent('season_data_updated', { seasonYear, at: nowIso() });

  return { races: races.length, drivers: drivers.length, constructors: constructors.length };
}

export type ResultSyncIssue = { round: number; reason: 'no_data' | 'fetch_error' | 'rate_limited' | 'save_error' };

export async function syncCompletedRaceResults(seasonYear: number, targetRound?: number) {
  const nowTs = Date.now();
  const refreshWindowMs = 48 * 60 * 60 * 1000;
  const hasStarted = (value: unknown) => {
    if (!value) return false;
    const ts = new Date(String(value)).getTime();
    return Number.isFinite(ts) && ts < nowTs;
  };

  const raceRows = db()
    .prepare(
      'select round, quali_start, sprint_quali_start, sprint_race_start, race_start from races where season_year = ? order by round desc'
    )
    .all(seasonYear) as any[];

  const existingByRound = new Map<number, any>();
  for (const r of db()
    .prepare(
      'select round, pole_driver_id, p1_driver_id, p2_driver_id, p3_driver_id, sprint_pole_driver_id, sprint_p1_driver_id, sprint_p2_driver_id, sprint_p3_driver_id from race_results where season_year = ?'
    )
    .all(seasonYear) as any[]) {
    existingByRound.set(Number(r.round), r);
  }

  const driverIdByPermanentNumber = new Map<string, string>();
  for (const d of db().prepare('select driver_id, permanent_number from drivers').all() as any[]) {
    const num = d?.permanent_number ? String(d.permanent_number).trim() : '';
    const driverId = d?.driver_id ? String(d.driver_id).trim() : '';
    if (num && driverId) driverIdByPermanentNumber.set(num, driverId);
  }

  const eligible = raceRows.flatMap((r) => {
    const round = Number(r.round);
    if (targetRound !== undefined && targetRound !== round) return [];
    const times = [r.quali_start, r.sprint_quali_start, r.sprint_race_start, r.race_start];
    if (!times.some(hasStarted)) return [];

    const prev = existingByRound.get(round);
    // Recheck recent results for corrections, but don't spend quota on complete older rounds.
    const refresh = targetRound !== undefined || times.some(
      (time) => hasStarted(time) && nowTs - Date.parse(String(time)) < refreshWindowMs
    );
    const hasSprintWeekend = Boolean(r.sprint_quali_start || r.sprint_race_start);
    const raceStarted = hasStarted(r.race_start);
    const sprintStarted = hasStarted(r.sprint_race_start) || raceStarted;

    return [{
      ...r,
      hasSprintWeekend,
      sprintStarted,
      racePoleReady: (hasStarted(r.quali_start) || raceStarted) && (refresh || !prev?.pole_driver_id),
      racePodiumReady: raceStarted && (refresh || !prev?.p1_driver_id || !prev?.p2_driver_id || !prev?.p3_driver_id),
      sprintPoleReady: hasSprintWeekend && (hasStarted(r.sprint_quali_start) || sprintStarted) &&
        (refresh || !prev?.sprint_pole_driver_id),
      sprintPodiumReady: hasSprintWeekend && sprintStarted &&
        (refresh || !prev?.sprint_p1_driver_id || !prev?.sprint_p2_driver_id || !prev?.sprint_p3_driver_id),
    }];
  });
  const toSync = eligible.filter((r) => r.racePoleReady || r.racePodiumReady || r.sprintPoleReady || r.sprintPodiumReady);
  const eligibleRounds = eligible.map((r) => Number(r.round));

  const upsert = db().prepare(
    `insert into race_results (
       season_year, round,
       pole_driver_id, p1_driver_id, p2_driver_id, p3_driver_id,
       sprint_pole_driver_id, sprint_p1_driver_id, sprint_p2_driver_id, sprint_p3_driver_id,
       source, fetched_at, raw_json
     )
     values (
       @season_year, @round,
       @pole_driver_id, @p1_driver_id, @p2_driver_id, @p3_driver_id,
       @sprint_pole_driver_id, @sprint_p1_driver_id, @sprint_p2_driver_id, @sprint_p3_driver_id,
       @source, @fetched_at, @raw_json
     )
     on conflict (season_year, round) do update set
       pole_driver_id=excluded.pole_driver_id,
       p1_driver_id=excluded.p1_driver_id,
       p2_driver_id=excluded.p2_driver_id,
       p3_driver_id=excluded.p3_driver_id,
       sprint_pole_driver_id=excluded.sprint_pole_driver_id,
       sprint_p1_driver_id=excluded.sprint_p1_driver_id,
       sprint_p2_driver_id=excluded.sprint_p2_driver_id,
       sprint_p3_driver_id=excluded.sprint_p3_driver_id,
       source=excluded.source,
       fetched_at=excluded.fetched_at,
       raw_json=excluded.raw_json`
  );

  let synced = 0;
  let skipped = 0;
  let changed = 0;
  const skippedDetails: ResultSyncIssue[] = [];
  const partialDetails: ResultSyncIssue[] = [];
  let rateLimited = false;
  for (const r of toSync) {
    const round = Number(r.round);
    if (rateLimited) {
      skipped++;
      skippedDetails.push({ round, reason: 'rate_limited' });
      continue;
    }

    try {
      const prev = existingByRound.get(round);
      const { hasSprintWeekend, racePoleReady, racePodiumReady, sprintPoleReady, sprintPodiumReady } = r;

      let fetchFailed = false;
      async function fetchResult<T>(load: () => Promise<T>) {
        if (rateLimited) return null;
        try {
          return await load();
        } catch (error) {
          fetchFailed = true;
          rateLimited = error instanceof F1ApiError && error.status === 429;
          console.warn(`[f1] Results fetch failed for ${seasonYear} round ${round}:`, error);
          return null;
        }
      }

      const pole = racePoleReady ? await fetchResult(() => fetchQualifyingPoleDriverId(seasonYear, round)) : null;
      const racePodium = racePodiumReady ? await fetchResult(() => fetchRacePodiumDriverIds(seasonYear, round)) : null;
      let sprintPole: string | null = null;
      if (sprintPoleReady) {
        sprintPole = await fetchResult(() => fetchSprintPoleDriverId(seasonYear, round));

        if (!sprintPole) {
          const openF1Number = await fetchResult(() => fetchOpenF1SprintQualiPoleDriverNumber(
            seasonYear,
            r.sprint_quali_start ? String(r.sprint_quali_start) : null
          ));
          if (openF1Number) sprintPole = driverIdByPermanentNumber.get(openF1Number) ?? null;
        }

        if (!sprintPole && r.sprintStarted) {
          sprintPole = await fetchResult(() => fetchSprintGridPoleDriverId(seasonYear, round));
        }
      }
      const sprintPodium = sprintPodiumReady ? await fetchResult(() => fetchSprintPodiumDriverIds(seasonYear, round)) : null;

      const hasFetchedData = pole || racePodium?.p1 || racePodium?.p2 || racePodium?.p3 ||
        sprintPole || sprintPodium?.p1 || sprintPodium?.p2 || sprintPodium?.p3;
      const fetchIssue = rateLimited ? 'rate_limited' : 'fetch_error';
      if (!hasFetchedData) {
        skipped++;
        skippedDetails.push({ round, reason: fetchFailed ? fetchIssue : 'no_data' });
        continue;
      }

      const row = {
        season_year: seasonYear,
        round,
        pole_driver_id: pole ?? (prev?.pole_driver_id ? String(prev.pole_driver_id) : null),
        p1_driver_id: racePodium?.p1 ?? (prev?.p1_driver_id ? String(prev.p1_driver_id) : null),
        p2_driver_id: racePodium?.p2 ?? (prev?.p2_driver_id ? String(prev.p2_driver_id) : null),
        p3_driver_id: racePodium?.p3 ?? (prev?.p3_driver_id ? String(prev.p3_driver_id) : null),
        sprint_pole_driver_id: hasSprintWeekend
          ? sprintPole ?? (prev?.sprint_pole_driver_id ? String(prev.sprint_pole_driver_id) : null)
          : null,
        sprint_p1_driver_id: hasSprintWeekend
          ? sprintPodium?.p1 ?? (prev?.sprint_p1_driver_id ? String(prev.sprint_p1_driver_id) : null)
          : null,
        sprint_p2_driver_id: hasSprintWeekend
          ? sprintPodium?.p2 ?? (prev?.sprint_p2_driver_id ? String(prev.sprint_p2_driver_id) : null)
          : null,
        sprint_p3_driver_id: hasSprintWeekend
          ? sprintPodium?.p3 ?? (prev?.sprint_p3_driver_id ? String(prev.sprint_p3_driver_id) : null)
          : null,
        source: 'ergast-compatible',
        fetched_at: nowIso(),
        raw_json: JSON.stringify({ race: racePodium?.raw ?? null, sprint: sprintPodium?.raw ?? null }),
      };

      const isChanged =
        !prev ||
        String(prev.pole_driver_id ?? '') !== String(row.pole_driver_id ?? '') ||
        String(prev.p1_driver_id ?? '') !== String(row.p1_driver_id ?? '') ||
        String(prev.p2_driver_id ?? '') !== String(row.p2_driver_id ?? '') ||
        String(prev.p3_driver_id ?? '') !== String(row.p3_driver_id ?? '') ||
        String(prev.sprint_pole_driver_id ?? '') !== String(row.sprint_pole_driver_id ?? '') ||
        String(prev.sprint_p1_driver_id ?? '') !== String(row.sprint_p1_driver_id ?? '') ||
        String(prev.sprint_p2_driver_id ?? '') !== String(row.sprint_p2_driver_id ?? '') ||
        String(prev.sprint_p3_driver_id ?? '') !== String(row.sprint_p3_driver_id ?? '');

      if (isChanged) {
        upsert.run(row);
        publishEvent('race_results_updated', { seasonYear, round, at: nowIso() });
        changed++;
      }
      synced++;
      if (fetchFailed) partialDetails.push({ round, reason: fetchIssue });
    } catch (error) {
      console.error(`[f1] Could not save results for ${seasonYear} round ${round}:`, error);
      skipped++;
      skippedDetails.push({ round, reason: 'save_error' });
    }
  }

  return { eligible: eligible.length, toSync: toSync.length, synced, skipped, changed, eligibleRounds, skippedDetails, partialDetails };
}
