// Both the setup page and /audit use the same intake selections.
const catalog = require("./account-connectors.json");

// Q5 records the systems a person uses, including names on the intake's multi-select
// and the role kit in connections.md. Recording one does not provision a connector.
const accountNames = [...catalog.core, ...catalog.role].map(name => name.toLowerCase());
const roleChoices = new Set([
  ...accountNames, "none", "n/a", "amazon", "cin7", "junip", "figma", "canva", "runway", "power bi",
  "datahub", "supabase", "github", "n8n", "apify", "datadoe", "cowork", "chrome-devtools",
  "playwright", "higgsfield", "better-notion", "better-notion-mcp", "n8n-mcp", "slack-drafts",
]);
const nz = /^(?:nz|new zealand|manukora(?: limited)?)$/;
const us = /^(?:us|usa|united states|ora(?: foods(?: inc\.?)?)?)$/;

function xeroEntities(choice) {
  if (!/^xero(?=$|[- (])/.test(choice)) return null;
  const detail = choice.slice(4).replace(/^\s*(?:-\s*|for\s+)?/, "").trim();
  const both = ["xero-manukora", "xero-ora"];
  if (!detail || /^\(?(?:both(?: entities)?|finance|read[- ]only)\)?$/.test(detail)) return both;
  // The role guide uses both server IDs in parentheses. Staff-facing labels also
  // spell out the legal entity and country, such as "Xero for Ora Foods (US)".
  const qualified = detail.replace(/^\(?([^()]+?)\s+only\)?$/, "$1");
  const parts = qualified.split(/\s*(?:\band\b|[&/+,()])\s*/).filter(Boolean);
  const found = new Set();
  for (const part of parts) {
    if (/^read[- ]only$/.test(part)) continue;
    const entity = part.replace(/^xero[- ]/, "");
    if (nz.test(entity)) found.add("xero-manukora");
    else if (us.test(entity)) found.add("xero-ora");
    else return null;
  }
  return found.size ? [...found] : null;
}

function connectorPlan(intake) {
  const plain = intake.replace(/\*\*/g, "");
  const line = plain.match(/^[ \t]*(?:[-*][ \t]+)?Role picks:[ \t]*([^\r\n]*)/im);
  const answer = line?.[1].trim() || "";
  // Retain entity hints for Xero and accept older annotated choices such as "Shopify (orders)".
  const items = (answer.match(/(?:[^,;|()]|\([^)]*\)|,\s*read[- ]only(?: access)?(?=\s*[,;|]|\s*$))+/gi) || []).map(part => part.trim()).filter(Boolean);
  const addOns = plain.split(/^## Add-ons chosen/im)[1]?.split(/^## /m)[0] || "";
  const picks = [];
  const entities = new Set();
  const declinedEntities = new Set();
  const unknownPicks = [];
  for (const item of items) {
    const lower = item.toLowerCase().replace(/,\s*read[- ]only(?: access)?$/, "").trim();
    const declined = lower.startsWith("no ");
    const choice = declined ? lower.slice(3).trim() : lower;
    const role = accountNames.includes(choice) ? choice : choice.replace(/\s*\([^)]*\)\s*$/, "").trim();
    const xero = xeroEntities(choice);
    if (xero) {
      const selected = declined ? declinedEntities : entities;
      for (const entity of xero) selected.add(entity);
    } else if (roleChoices.has(role)) {
      if (!declined) picks.push(role);
    } else if (!(declined && /^(?:(?:additional|extra|other|role[- ]specific) )?(?:connectors|tools|add-ons)(?: needed)?$/.test(choice))) {
      unknownPicks.push(item);
    }
  }
  const servers = ["xero-manukora", "xero-ora"].filter(name => entities.has(name) && !declinedEntities.has(name));
  for (const name of ["datadoe", "higgsfield", "better-notion-mcp"]) {
    if (picks.includes(name) || (name === "better-notion-mcp" && picks.includes("better-notion"))) servers.push(name);
  }
  for (const [choice, name] of [["n8n", "n8n-mcp"], ["github", "github"]]) {
    if (new RegExp("^\\s*[-*]\\s+" + choice + "\\b", "im").test(addOns)) servers.push(name);
  }
  const noGrain = /meeting_provider:\s*none\b/i.test(plain);
  const accounts = catalog.core.filter(name => name !== "Grain" || !noGrain);
  accounts.push(...catalog.role.filter(name => picks.includes(name.toLowerCase())));
  const roleRecorded = items.length > unknownPicks.length;
  return { accounts, servers, roleRecorded, roleInputPresent: Boolean(answer), unknownPicks };
}
module.exports = { connectorPlan };
