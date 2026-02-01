import { createAgent } from '@lucid-agents/core';
import { http } from '@lucid-agents/http';
import { createAgentApp } from '@lucid-agents/hono';
import { payments, paymentsFromEnv } from '@lucid-agents/payments';
import { analytics, getSummary, getAllTransactions, exportToCSV } from '@lucid-agents/analytics';
import { z } from 'zod';

const agent = await createAgent({
  name: 'tennis-agent',
  version: '1.0.0',
  description: 'Real-time tennis data: ATP/WTA live matches, Australian Open, rankings, and tournament schedules via ESPN.',
})
  .use(http())
  .use(payments({ config: paymentsFromEnv() }))
  .use(analytics())
  .build();

const { app, addEntrypoint } = await createAgentApp(agent);

// === HELPER: Fetch ESPN data ===
async function fetchESPN(path: string) {
  const response = await fetch(`https://site.api.espn.com/apis/site/v2/sports/tennis/${path}`);
  if (!response.ok) throw new Error(`ESPN API error: ${response.status}`);
  return response.json();
}

// Parse match from ESPN format
function parseMatch(comp: any) {
  return {
    id: comp.id,
    date: comp.date,
    status: comp.status?.type?.description || 'Unknown',
    venue: comp.venue?.fullName || 'TBD',
    court: comp.venue?.court || 'TBD',
    broadcast: comp.broadcast || 'N/A',
    competitors: comp.competitors?.map((c: any) => ({
      name: c.athlete?.displayName || 'TBD',
      country: c.athlete?.flag?.alt || 'N/A',
      winner: c.winner || false,
      sets: c.linescores?.map((s: any) => s.value) || [],
    })) || [],
    result: comp.notes?.[0]?.text || null,
  };
}

// === FREE ENDPOINT: Overview ===
addEntrypoint({
  key: 'overview',
  description: 'Free overview - current tennis events and live matches',
  input: z.object({}),
  price: { amount: 0 },
  handler: async () => {
    const [atp, wta] = await Promise.all([
      fetchESPN('atp/scoreboard'),
      fetchESPN('wta/scoreboard'),
    ]);

    const atpEvents = atp.events?.map((e: any) => ({
      name: e.name,
      dates: `${e.date?.substring(0, 10)} to ${e.endDate?.substring(0, 10)}`,
      matchCount: e.groupings?.reduce((sum: number, g: any) => 
        sum + (g.competitions?.length || 0), 0) || 0,
    })) || [];

    const wtaEvents = wta.events?.map((e: any) => ({
      name: e.name,
      dates: `${e.date?.substring(0, 10)} to ${e.endDate?.substring(0, 10)}`,
      matchCount: e.groupings?.reduce((sum: number, g: any) => 
        sum + (g.competitions?.length || 0), 0) || 0,
    })) || [];

    return {
      output: {
        atp: { season: atp.season?.year, events: atpEvents },
        wta: { season: wta.season?.year, events: wtaEvents },
        fetchedAt: new Date().toISOString(),
        dataSource: 'ESPN Tennis API (live)',
      },
    };
  },
});

// === PAID ENDPOINT 1 ($0.001): ATP Live Matches ===
addEntrypoint({
  key: 'atp-live',
  description: 'ATP Tour live and recent matches',
  input: z.object({
    limit: z.number().optional().default(20),
    grouping: z.string().optional().describe('Filter by grouping: mens-singles, mens-doubles'),
  }),
  price: { amount: 1000 },
  handler: async (ctx) => {
    const data = await fetchESPN('atp/scoreboard');
    
    let matches: any[] = [];
    for (const event of data.events || []) {
      for (const group of event.groupings || []) {
        if (ctx.input.grouping && group.grouping?.slug !== ctx.input.grouping) continue;
        for (const comp of group.competitions || []) {
          matches.push({
            tournament: event.name,
            round: group.grouping?.displayName || 'Unknown',
            ...parseMatch(comp),
          });
        }
      }
    }

    matches = matches.slice(0, ctx.input.limit);

    return {
      output: {
        tour: 'ATP',
        matchCount: matches.length,
        matches,
        fetchedAt: new Date().toISOString(),
      },
    };
  },
});

// === PAID ENDPOINT 2 ($0.001): WTA Live Matches ===
addEntrypoint({
  key: 'wta-live',
  description: 'WTA Tour live and recent matches',
  input: z.object({
    limit: z.number().optional().default(20),
    grouping: z.string().optional().describe('Filter by grouping: womens-singles, womens-doubles'),
  }),
  price: { amount: 1000 },
  handler: async (ctx) => {
    const data = await fetchESPN('wta/scoreboard');
    
    let matches: any[] = [];
    for (const event of data.events || []) {
      for (const group of event.groupings || []) {
        if (ctx.input.grouping && group.grouping?.slug !== ctx.input.grouping) continue;
        for (const comp of group.competitions || []) {
          matches.push({
            tournament: event.name,
            round: group.grouping?.displayName || 'Unknown',
            ...parseMatch(comp),
          });
        }
      }
    }

    matches = matches.slice(0, ctx.input.limit);

    return {
      output: {
        tour: 'WTA',
        matchCount: matches.length,
        matches,
        fetchedAt: new Date().toISOString(),
      },
    };
  },
});

// === PAID ENDPOINT 3 ($0.002): Match Details ===
addEntrypoint({
  key: 'match-details',
  description: 'Get detailed match info by ID',
  input: z.object({
    matchId: z.string(),
    tour: z.enum(['atp', 'wta']).optional().default('atp'),
  }),
  price: { amount: 2000 },
  handler: async (ctx) => {
    const data = await fetchESPN(`${ctx.input.tour}/scoreboard`);
    
    for (const event of data.events || []) {
      for (const group of event.groupings || []) {
        for (const comp of group.competitions || []) {
          if (comp.id === ctx.input.matchId) {
            return {
              output: {
                tournament: event.name,
                round: group.grouping?.displayName,
                match: parseMatch(comp),
                fetchedAt: new Date().toISOString(),
              },
            };
          }
        }
      }
    }

    return { output: { error: 'Match not found', matchId: ctx.input.matchId } };
  },
});

// === PAID ENDPOINT 4 ($0.002): Tournament Matches ===
addEntrypoint({
  key: 'tournament-matches',
  description: 'Get all matches from a specific tournament',
  input: z.object({
    tournamentName: z.string().describe('Tournament name to search (e.g., Australian Open)'),
    tour: z.enum(['atp', 'wta', 'both']).optional().default('both'),
  }),
  price: { amount: 2000 },
  handler: async (ctx) => {
    const searchName = ctx.input.tournamentName.toLowerCase();
    const results: any[] = [];

    const tours = ctx.input.tour === 'both' ? ['atp', 'wta'] : [ctx.input.tour];

    for (const tour of tours) {
      const data = await fetchESPN(`${tour}/scoreboard`);
      for (const event of data.events || []) {
        if (event.name.toLowerCase().includes(searchName)) {
          const matches: any[] = [];
          for (const group of event.groupings || []) {
            for (const comp of group.competitions || []) {
              matches.push({
                round: group.grouping?.displayName,
                ...parseMatch(comp),
              });
            }
          }
          results.push({
            tour: tour.toUpperCase(),
            tournament: event.name,
            dates: `${event.date?.substring(0, 10)} to ${event.endDate?.substring(0, 10)}`,
            matchCount: matches.length,
            matches,
          });
        }
      }
    }

    return {
      output: {
        query: ctx.input.tournamentName,
        found: results.length,
        tournaments: results,
        fetchedAt: new Date().toISOString(),
      },
    };
  },
});

// === PAID ENDPOINT 5 ($0.003): Combined Live Summary ===
addEntrypoint({
  key: 'live-summary',
  description: 'Premium combined ATP + WTA live match summary with analysis',
  input: z.object({
    limit: z.number().optional().default(10),
  }),
  price: { amount: 3000 },
  handler: async (ctx) => {
    const [atp, wta] = await Promise.all([
      fetchESPN('atp/scoreboard'),
      fetchESPN('wta/scoreboard'),
    ]);

    const parseMatches = (data: any, tour: string) => {
      const matches: any[] = [];
      for (const event of data.events || []) {
        for (const group of event.groupings || []) {
          for (const comp of group.competitions || []) {
            matches.push({
              tour,
              tournament: event.name,
              round: group.grouping?.displayName,
              ...parseMatch(comp),
            });
          }
        }
      }
      return matches;
    };

    const atpMatches = parseMatches(atp, 'ATP');
    const wtaMatches = parseMatches(wta, 'WTA');
    
    const liveMatches = [...atpMatches, ...wtaMatches]
      .filter(m => m.status === 'In Progress' || m.status === 'Live')
      .slice(0, ctx.input.limit);

    const recentResults = [...atpMatches, ...wtaMatches]
      .filter(m => m.status === 'Final')
      .slice(0, ctx.input.limit);

    return {
      output: {
        liveNow: liveMatches.length,
        liveMatches,
        recentResults: recentResults.length,
        results: recentResults,
        summary: {
          atpTournaments: atp.events?.length || 0,
          wtaTournaments: wta.events?.length || 0,
          totalAtpMatches: atpMatches.length,
          totalWtaMatches: wtaMatches.length,
        },
        fetchedAt: new Date().toISOString(),
      },
    };
  },
});

// === ANALYTICS ENDPOINTS ===
addEntrypoint({
  key: 'analytics',
  description: 'Payment analytics summary',
  input: z.object({
    windowMs: z.number().optional().describe('Time window in ms'),
  }),
  price: { amount: 0 },
  handler: async (ctx) => {
    const tracker = agent.analytics?.paymentTracker;
    if (!tracker) return { output: { error: 'Analytics not available' } };
    const summary = await getSummary(tracker, ctx.input.windowMs);
    return {
      output: {
        ...summary,
        outgoingTotal: summary.outgoingTotal.toString(),
        incomingTotal: summary.incomingTotal.toString(),
        netTotal: summary.netTotal.toString(),
      },
    };
  },
});

addEntrypoint({
  key: 'analytics-transactions',
  description: 'Recent payment transactions',
  input: z.object({
    windowMs: z.number().optional(),
    limit: z.number().optional().default(50),
  }),
  price: { amount: 0 },
  handler: async (ctx) => {
    const tracker = agent.analytics?.paymentTracker;
    if (!tracker) return { output: { transactions: [] } };
    const txs = await getAllTransactions(tracker, ctx.input.windowMs);
    return { output: { transactions: txs.slice(0, ctx.input.limit) } };
  },
});

// === ERC-8004 Registration Endpoint ===
app.get('/.well-known/erc8004.json', (c) => {
  const baseUrl = process.env.RAILWAY_PUBLIC_DOMAIN 
    ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`
    : 'https://tennis-agent-production.up.railway.app';
  
  return c.json({
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name: "tennis-agent",
    description: "Real-time tennis data: ATP/WTA live matches, Australian Open, rankings via ESPN. 1 free + 5 paid endpoints.",
    image: `${baseUrl}/icon.png`,
    services: [
      { name: "web", endpoint: baseUrl },
      { name: "A2A", endpoint: `${baseUrl}/.well-known/agent.json`, version: "0.3.0" }
    ],
    x402Support: true,
    active: true,
    registrations: [],
    supportedTrust: ["reputation"]
  });
});

const port = Number(process.env.PORT ?? 3000);
console.log(`🎾 Tennis Agent running on port ${port}`);

export default { port, fetch: app.fetch };
