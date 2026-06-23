#!/usr/bin/env node
/**
 * HubSpot CRM tool for NanoClaw agents.
 *
 * Usage (via bash in agent):
 *   node /tools/hubspot.mjs me
 *   node /tools/hubspot.mjs pipelines
 *
 *   # Contacts
 *   node /tools/hubspot.mjs list-contacts [--search "term"] [--limit 20]
 *   node /tools/hubspot.mjs get-contact <id-or-email>
 *   node /tools/hubspot.mjs create-contact --email X [--firstname Y] [--lastname Z] [--phone P] [--company C] [--properties '{"...":"..."}']
 *   node /tools/hubspot.mjs update-contact <id> [--firstname Y] [--lastname Z] [--properties '{"...":"..."}']
 *
 *   # Companies
 *   node /tools/hubspot.mjs list-companies [--search "term"] [--limit 20]
 *   node /tools/hubspot.mjs get-company <id>
 *   node /tools/hubspot.mjs create-company --name X [--domain Y] [--properties '{"...":"..."}']
 *
 *   # Deals
 *   node /tools/hubspot.mjs list-deals [--limit 20] [--stage stageId]
 *   node /tools/hubspot.mjs get-deal <id>
 *   node /tools/hubspot.mjs create-deal --name X [--amount N] [--stage stageId] [--pipeline pipelineId] [--contact-id C] [--company-id C] [--close-date YYYY-MM-DD]
 *   node /tools/hubspot.mjs update-deal <id> [--stage stageId] [--amount N] [--properties '{"...":"..."}']
 *
 *   # Engagements
 *   node /tools/hubspot.mjs log-email --contact-id X --subject S --body B [--from-email F] [--to-email T] [--direction INCOMING|OUTGOING] [--timestamp ISO] [--deal-id D]
 *   node /tools/hubspot.mjs log-note --contact-id X --body B [--deal-id D] [--timestamp ISO]
 *   node /tools/hubspot.mjs get-engagements --contact-id X [--type emails|notes] [--limit 20]
 *
 * Requires env vars:
 *   HUBSPOT_TOKEN       Private App access token (Settings > Integrations > Private Apps)
 *   HUBSPOT_BASE_URL    optional override (defaults to https://api.hubapi.com)
 */

const HUBSPOT_BASE_URL = (process.env.HUBSPOT_BASE_URL || 'https://api.hubapi.com').replace(/\/$/, '');
const HUBSPOT_TOKEN = process.env.HUBSPOT_TOKEN;

function authHeader() {
  if (!HUBSPOT_TOKEN) {
    throw new Error('HubSpot not configured. Set HUBSPOT_TOKEN in .env (Private App access token).');
  }
  return `Bearer ${HUBSPOT_TOKEN}`;
}

async function hs(pathname, options = {}) {
  const res = await fetch(`${HUBSPOT_BASE_URL}${pathname}`, {
    headers: {
      Authorization: authHeader(),
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    ...options,
  });
  if (res.status === 204) return null;
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    const msg = data?.message || data?.error || JSON.stringify(data);
    const detail = data?.errors?.map((e) => e.message).join('; ');
    throw new Error(`HubSpot API ${res.status}: ${detail || msg}`);
  }
  return data;
}

function parseFlags(args) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = args[i + 1];
      if (next === undefined || next.startsWith('--')) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    } else {
      positional.push(a);
    }
  }
  return { flags, positional };
}

function parseProperties(flags, builtinMap = {}) {
  const props = {};
  for (const [flag, propName] of Object.entries(builtinMap)) {
    if (flags[flag] !== undefined && flags[flag] !== true) {
      props[propName] = String(flags[flag]);
    }
  }
  if (flags.properties) {
    try {
      const extra = JSON.parse(flags.properties);
      Object.assign(props, extra);
    } catch (e) {
      throw new Error(`--properties must be valid JSON: ${e.message}`);
    }
  }
  return props;
}

function toMs(timestamp) {
  if (!timestamp) return Date.now();
  if (/^\d+$/.test(timestamp)) return Number(timestamp);
  const t = new Date(timestamp).getTime();
  if (Number.isNaN(t)) throw new Error(`Invalid timestamp: ${timestamp}`);
  return t;
}

function flattenContact(c) {
  const p = c.properties || {};
  return {
    id: c.id,
    email: p.email,
    firstname: p.firstname,
    lastname: p.lastname,
    phone: p.phone,
    company: p.company,
    lifecyclestage: p.lifecyclestage,
    createdate: p.createdate,
    lastmodifieddate: p.lastmodifieddate,
    url: `https://app.hubspot.com/contacts/_/contact/${c.id}`,
  };
}

function flattenDeal(d) {
  const p = d.properties || {};
  return {
    id: d.id,
    dealname: p.dealname,
    amount: p.amount,
    dealstage: p.dealstage,
    pipeline: p.pipeline,
    closedate: p.closedate,
    createdate: p.createdate,
    hs_lastmodifieddate: p.hs_lastmodifieddate,
    url: `https://app.hubspot.com/contacts/_/deal/${d.id}`,
  };
}

function flattenCompany(c) {
  const p = c.properties || {};
  return {
    id: c.id,
    name: p.name,
    domain: p.domain,
    industry: p.industry,
    city: p.city,
    country: p.country,
    createdate: p.createdate,
    url: `https://app.hubspot.com/contacts/_/company/${c.id}`,
  };
}

// HubSpot v4 default association endpoint — uses the standard association
// type for the from/to object pair (no need to look up type IDs).
async function associateDefault(fromType, fromId, toType, toId) {
  return hs(`/crm/v4/objects/${fromType}/${fromId}/associations/default/${toType}/${toId}`, {
    method: 'PUT',
  });
}

const CONTACT_PROPS = 'email,firstname,lastname,phone,company,lifecyclestage,createdate,lastmodifieddate';
const DEAL_PROPS = 'dealname,amount,dealstage,pipeline,closedate,createdate,hs_lastmodifieddate';
const COMPANY_PROPS = 'name,domain,industry,city,country,createdate';

const command = process.argv[2];
const rawArgs = process.argv.slice(3);

try {
  if (!command || command === '--help' || command === '-h') {
    console.log(
      'Commands: me, pipelines, list-contacts, get-contact, create-contact, update-contact, ' +
        'list-companies, get-company, create-company, list-deals, get-deal, create-deal, update-deal, ' +
        'log-email, log-note, get-engagements',
    );
    process.exit(0);
  }

  if (command === 'me') {
    const data = await hs('/account-info/v3/details');
    console.log(JSON.stringify(data, null, 2));

  } else if (command === 'pipelines') {
    const data = await hs('/crm/v3/pipelines/deals');
    const pipelines = (data.results || []).map((p) => ({
      id: p.id,
      label: p.label,
      stages: (p.stages || []).map((s) => ({
        id: s.id,
        label: s.label,
        probability: s.metadata?.probability,
      })),
    }));
    console.log(JSON.stringify(pipelines, null, 2));

  } else if (command === 'list-contacts') {
    const { flags } = parseFlags(rawArgs);
    const limit = Math.min(parseInt(flags.limit) || 20, 100);
    if (flags.search) {
      const body = {
        filterGroups: [
          { filters: [{ propertyName: 'email', operator: 'CONTAINS_TOKEN', value: flags.search }] },
          { filters: [{ propertyName: 'firstname', operator: 'CONTAINS_TOKEN', value: flags.search }] },
          { filters: [{ propertyName: 'lastname', operator: 'CONTAINS_TOKEN', value: flags.search }] },
          { filters: [{ propertyName: 'company', operator: 'CONTAINS_TOKEN', value: flags.search }] },
        ],
        properties: CONTACT_PROPS.split(','),
        limit,
      };
      const data = await hs('/crm/v3/objects/contacts/search', {
        method: 'POST',
        body: JSON.stringify(body),
      });
      console.log(
        JSON.stringify(
          { total: data.total, contacts: (data.results || []).map(flattenContact) },
          null,
          2,
        ),
      );
    } else {
      const data = await hs(`/crm/v3/objects/contacts?limit=${limit}&properties=${CONTACT_PROPS}`);
      console.log(
        JSON.stringify(
          { contacts: (data.results || []).map(flattenContact) },
          null,
          2,
        ),
      );
    }

  } else if (command === 'get-contact') {
    const idOrEmail = rawArgs[0];
    if (!idOrEmail) throw new Error('Usage: hubspot get-contact <id-or-email>');
    const isEmail = idOrEmail.includes('@');
    const pathname = isEmail
      ? `/crm/v3/objects/contacts/${encodeURIComponent(idOrEmail)}?idProperty=email&properties=${CONTACT_PROPS}`
      : `/crm/v3/objects/contacts/${idOrEmail}?properties=${CONTACT_PROPS}`;
    const data = await hs(pathname);
    console.log(JSON.stringify(flattenContact(data), null, 2));

  } else if (command === 'create-contact') {
    const { flags } = parseFlags(rawArgs);
    if (!flags.email) throw new Error('--email is required');
    const properties = parseProperties(flags, {
      email: 'email',
      firstname: 'firstname',
      lastname: 'lastname',
      phone: 'phone',
      company: 'company',
      lifecyclestage: 'lifecyclestage',
    });
    const data = await hs('/crm/v3/objects/contacts', {
      method: 'POST',
      body: JSON.stringify({ properties }),
    });
    console.log(JSON.stringify({ success: true, ...flattenContact(data) }, null, 2));

  } else if (command === 'update-contact') {
    const id = rawArgs[0];
    if (!id) throw new Error('Usage: hubspot update-contact <id> [--properties JSON] [--firstname X] ...');
    const { flags } = parseFlags(rawArgs.slice(1));
    const properties = parseProperties(flags, {
      email: 'email',
      firstname: 'firstname',
      lastname: 'lastname',
      phone: 'phone',
      company: 'company',
      lifecyclestage: 'lifecyclestage',
    });
    if (Object.keys(properties).length === 0) {
      throw new Error('Provide at least one property to update.');
    }
    const data = await hs(`/crm/v3/objects/contacts/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ properties }),
    });
    console.log(JSON.stringify({ success: true, ...flattenContact(data) }, null, 2));

  } else if (command === 'list-companies') {
    const { flags } = parseFlags(rawArgs);
    const limit = Math.min(parseInt(flags.limit) || 20, 100);
    if (flags.search) {
      const body = {
        filterGroups: [
          { filters: [{ propertyName: 'name', operator: 'CONTAINS_TOKEN', value: flags.search }] },
          { filters: [{ propertyName: 'domain', operator: 'CONTAINS_TOKEN', value: flags.search }] },
        ],
        properties: COMPANY_PROPS.split(','),
        limit,
      };
      const data = await hs('/crm/v3/objects/companies/search', {
        method: 'POST',
        body: JSON.stringify(body),
      });
      console.log(
        JSON.stringify(
          { total: data.total, companies: (data.results || []).map(flattenCompany) },
          null,
          2,
        ),
      );
    } else {
      const data = await hs(`/crm/v3/objects/companies?limit=${limit}&properties=${COMPANY_PROPS}`);
      console.log(
        JSON.stringify({ companies: (data.results || []).map(flattenCompany) }, null, 2),
      );
    }

  } else if (command === 'get-company') {
    const id = rawArgs[0];
    if (!id) throw new Error('Usage: hubspot get-company <id>');
    const data = await hs(`/crm/v3/objects/companies/${id}?properties=${COMPANY_PROPS}`);
    console.log(JSON.stringify(flattenCompany(data), null, 2));

  } else if (command === 'create-company') {
    const { flags } = parseFlags(rawArgs);
    if (!flags.name) throw new Error('--name is required');
    const properties = parseProperties(flags, {
      name: 'name',
      domain: 'domain',
      industry: 'industry',
      city: 'city',
      country: 'country',
    });
    const data = await hs('/crm/v3/objects/companies', {
      method: 'POST',
      body: JSON.stringify({ properties }),
    });
    console.log(JSON.stringify({ success: true, ...flattenCompany(data) }, null, 2));

  } else if (command === 'list-deals') {
    const { flags } = parseFlags(rawArgs);
    const limit = Math.min(parseInt(flags.limit) || 20, 100);
    if (flags.stage) {
      const body = {
        filterGroups: [
          { filters: [{ propertyName: 'dealstage', operator: 'EQ', value: flags.stage }] },
        ],
        properties: DEAL_PROPS.split(','),
        limit,
        sorts: [{ propertyName: 'hs_lastmodifieddate', direction: 'DESCENDING' }],
      };
      const data = await hs('/crm/v3/objects/deals/search', {
        method: 'POST',
        body: JSON.stringify(body),
      });
      console.log(
        JSON.stringify(
          { total: data.total, deals: (data.results || []).map(flattenDeal) },
          null,
          2,
        ),
      );
    } else {
      const data = await hs(`/crm/v3/objects/deals?limit=${limit}&properties=${DEAL_PROPS}`);
      console.log(JSON.stringify({ deals: (data.results || []).map(flattenDeal) }, null, 2));
    }

  } else if (command === 'get-deal') {
    const id = rawArgs[0];
    if (!id) throw new Error('Usage: hubspot get-deal <id>');
    const data = await hs(`/crm/v3/objects/deals/${id}?properties=${DEAL_PROPS}&associations=contacts,companies`);
    const out = flattenDeal(data);
    out.associations = {
      contacts: data.associations?.contacts?.results?.map((r) => r.id) || [],
      companies: data.associations?.companies?.results?.map((r) => r.id) || [],
    };
    console.log(JSON.stringify(out, null, 2));

  } else if (command === 'create-deal') {
    const { flags } = parseFlags(rawArgs);
    if (!flags.name) throw new Error('--name is required');
    const properties = parseProperties(flags, {
      name: 'dealname',
      amount: 'amount',
      stage: 'dealstage',
      pipeline: 'pipeline',
      'close-date': 'closedate',
    });
    const created = await hs('/crm/v3/objects/deals', {
      method: 'POST',
      body: JSON.stringify({ properties }),
    });
    if (flags['contact-id']) {
      await associateDefault('deals', created.id, 'contacts', flags['contact-id']);
    }
    if (flags['company-id']) {
      await associateDefault('deals', created.id, 'companies', flags['company-id']);
    }
    console.log(JSON.stringify({ success: true, ...flattenDeal(created) }, null, 2));

  } else if (command === 'update-deal') {
    const id = rawArgs[0];
    if (!id) throw new Error('Usage: hubspot update-deal <id> [--stage X] [--amount N] [--properties JSON]');
    const { flags } = parseFlags(rawArgs.slice(1));
    const properties = parseProperties(flags, {
      name: 'dealname',
      amount: 'amount',
      stage: 'dealstage',
      pipeline: 'pipeline',
      'close-date': 'closedate',
    });
    if (Object.keys(properties).length === 0) {
      throw new Error('Provide at least one property to update.');
    }
    const data = await hs(`/crm/v3/objects/deals/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ properties }),
    });
    console.log(JSON.stringify({ success: true, ...flattenDeal(data) }, null, 2));

  } else if (command === 'log-email') {
    const { flags } = parseFlags(rawArgs);
    if (!flags['contact-id']) throw new Error('--contact-id is required');
    if (!flags.subject) throw new Error('--subject is required');
    if (!flags.body) throw new Error('--body is required');
    const direction = (flags.direction || 'OUTGOING').toUpperCase();
    // HubSpot uses EMAIL for outgoing (logged by the user) and INCOMING_EMAIL for inbound.
    const hs_email_direction = direction === 'INCOMING' ? 'INCOMING_EMAIL' : 'EMAIL';
    const properties = {
      hs_timestamp: String(toMs(flags.timestamp)),
      hs_email_direction,
      hs_email_subject: flags.subject,
      hs_email_text: flags.body,
      hs_email_status: 'SENT',
    };
    if (flags['from-email']) properties.hs_email_from_email = flags['from-email'];
    if (flags['to-email']) properties.hs_email_to_email = flags['to-email'];
    const created = await hs('/crm/v3/objects/emails', {
      method: 'POST',
      body: JSON.stringify({ properties }),
    });
    await associateDefault('emails', created.id, 'contacts', flags['contact-id']);
    if (flags['deal-id']) {
      await associateDefault('emails', created.id, 'deals', flags['deal-id']);
    }
    console.log(
      JSON.stringify(
        {
          success: true,
          id: created.id,
          contact_id: flags['contact-id'],
          deal_id: flags['deal-id'] || null,
          subject: flags.subject,
          direction: hs_email_direction,
        },
        null,
        2,
      ),
    );

  } else if (command === 'log-note') {
    const { flags } = parseFlags(rawArgs);
    if (!flags['contact-id']) throw new Error('--contact-id is required');
    if (!flags.body) throw new Error('--body is required');
    const properties = {
      hs_timestamp: String(toMs(flags.timestamp)),
      hs_note_body: flags.body,
    };
    const created = await hs('/crm/v3/objects/notes', {
      method: 'POST',
      body: JSON.stringify({ properties }),
    });
    await associateDefault('notes', created.id, 'contacts', flags['contact-id']);
    if (flags['deal-id']) {
      await associateDefault('notes', created.id, 'deals', flags['deal-id']);
    }
    console.log(
      JSON.stringify(
        {
          success: true,
          id: created.id,
          contact_id: flags['contact-id'],
          deal_id: flags['deal-id'] || null,
        },
        null,
        2,
      ),
    );

  } else if (command === 'get-engagements') {
    const { flags } = parseFlags(rawArgs);
    if (!flags['contact-id']) throw new Error('--contact-id is required');
    const types = flags.type ? [flags.type] : ['emails', 'notes'];
    const limit = Math.min(parseInt(flags.limit) || 20, 50);
    const results = {};
    for (const type of types) {
      // List associated engagement IDs for the contact
      const assoc = await hs(
        `/crm/v4/objects/contacts/${flags['contact-id']}/associations/${type}?limit=${limit}`,
      );
      const ids = (assoc.results || []).map((r) => r.toObjectId);
      if (ids.length === 0) {
        results[type] = [];
        continue;
      }
      const props =
        type === 'emails'
          ? 'hs_timestamp,hs_email_subject,hs_email_text,hs_email_direction,hs_email_from_email,hs_email_to_email'
          : 'hs_timestamp,hs_note_body';
      const batch = await hs(`/crm/v3/objects/${type}/batch/read`, {
        method: 'POST',
        body: JSON.stringify({ properties: props.split(','), inputs: ids.map((id) => ({ id: String(id) })) }),
      });
      results[type] = (batch.results || []).map((e) => ({
        id: e.id,
        ...e.properties,
      }));
    }
    console.log(JSON.stringify(results, null, 2));

  } else {
    throw new Error(`Unknown command: ${command}. Run with --help to see commands.`);
  }
} catch (err) {
  console.error(JSON.stringify({ error: err.message }));
  process.exit(1);
}
