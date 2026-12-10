'use strict';

/**
 * Who may do what. One table, used by the server (every route checks it) and sent to the
 * dashboard (GET /auth/me), so menus only show what a person can open.
 *
 *   founder   everything
 *   hr        everything a founder can do (since 1.13: HR got every founder power, including deletes)
 *   lead      runs a team: production, bug triage, website enquiries, their team's leave (not attendance, since 1.21)
 *   inventory view + export: everyone; add, edit, import: founder, hr, lead; delete: founder
 *   employee  their own attendance and leave, the calendar, production (updates the stages given to them),
 *             projects (read, log problems, site visits and project events), bug reports (read and comment)
 *   intern    (since 1.14) like an employee: attendance, leave, calendar, projects and events, production
 *             stages given to them, bug reports; but cannot register, move or return tagged assets
 *
 * Founders do not track attendance (since 1.14): they count as always present; they still take leave.
 * Deleting people (since 1.14): founders, HR and the super user (users.delete). The account is removed
 * from every list and cannot sign in again, but its name stays on everything it did (history stays readable).
 *
 * Lead powers (since 1.13): founders, HR and the super user can give one employee lead powers (a person
 * who leads a team but keeps the Employee role). They then get every permission a lead has (create and run
 * projects, clients, production, assets, their team's leave) until the powers are taken back.
 * See POST /users/:id/lead-powers in src/auth.js.
 *
 * Personal data stays narrow: website enquiries (customer names, phones) are founder + lead only,
 * HR records (joining date, employee id, emergency contact) are founder + hr only (and the person),
 * and a colleague's leave reason is only seen by whoever approves it.
 */
const ROLES = ['founder', 'hr', 'lead', 'employee', 'intern'];
const ROLE_LABELS = { founder: 'Founder', hr: 'HR', lead: 'Lead', employee: 'Employee', intern: 'Intern' };
/** Roles that do not track attendance: always present (leave still works). */
const NO_ATTENDANCE = ['founder'];
// The secret super user (SUPERUSER_EMAIL / SUPERUSER_PASSWORD on the server): every permission, above
// founders, and hidden from everyone else. Not in ROLES, so nobody can give this role to an account.
const SUPERUSER = 'superuser';

const ALL = ROLES;
const PERMISSIONS = {
  // people
  'users.view': ALL,                         // directory: name, role, team, title, work email and phone
  'users.manage': ['founder', 'hr'],         // add people, change roles and teams, reset passwords, switch off (suspend)
  'users.delete': ['founder'],               // delete a person for good (HR too, see below); their history stays
  'users.hr_records': ['founder', 'hr'],     // joining date, employee id, emergency contact
  'users.grant_lead': ['founder', 'hr'],     // give an employee lead powers, or take them back
  // attendance and leave
  'attendance.self': ALL,
  'attendance.team': [],                     // nobody since 1.21: attendance is private (only founders, HR, super user see others)
  'attendance.all': ['founder', 'hr'],
  'attendance.edit': ['founder', 'hr'],      // correct anyone's day
  'leave.self': ALL,
  'leave.approve_team': ['lead'],            // their own team
  'leave.approve_all': ['founder', 'hr'],
  'holidays.manage': ['founder', 'hr'],
  'hr.policy': ['founder', 'hr'],            // (since 1.17) leave types and rules, comp off, work week, reimbursement settings
  // reimbursements (since 1.17): everyone fills their own expense claims; HR approves, rejects and pays;
  // a lead sees (and prints) the claims of their own team
  'reimburse.self': ALL,
  'reimburse.team': ['lead'],
  'reimburse.manage': ['founder', 'hr'],
  'calendar.view': ALL,
  'calendar.manage': ['founder', 'hr', 'lead'],
  // production
  'production.view': ['founder', 'lead', 'employee', 'intern'],
  'production.manage': ['founder', 'lead'],  // add units, change stages and dates, assign people
  'production.update_assigned': ['founder', 'lead', 'employee', 'intern'], // tick off stages given to you
  'production.delete': ['founder'],
  // projects: customer installations, their robots, problems, solutions and site visits
  'projects.view': ['founder', 'lead', 'employee', 'intern'],   // every project and its record; customer contact only for the project's team
  'projects.manage': ['founder', 'lead'],             // create, edit, team, robots, status
  'projects.log': ['founder', 'lead', 'employee', 'intern'],    // log problems, solutions, site visits, notes, project events
  'projects.delete': ['founder'],
  // clients: the companies the projects are for (company contacts like the site contact: managers and their project teams)
  'clients.view': ['founder', 'lead', 'employee', 'intern'],
  'clients.manage': ['founder', 'lead'],
  'clients.delete': ['founder'],
  // bulk import from spreadsheets (people, clients, projects, robots, equipment, past problems): the super user only
  'data.import': [],
  // inventory (separate Nextup inventory app): IT gadgets, panel items, robot items
  'inventory.view': ALL,                              // see every group, search, export PDF / Excel
  'inventory.manage': ['founder', 'hr', 'lead'],      // add, edit, stock in/out, CSV import
  'inventory.delete': ['founder'],
  // assets: every part with its own tag, in a tree under a project (panel › relays, robot arm › bolts)
  'assets.view': ['founder', 'lead', 'employee', 'intern'],
  'assets.manage': ['founder', 'lead', 'employee'],   // register, take parts from stock, move, return, print labels
  'assets.delete': ['founder'],                       // remove a tag made by mistake
  // tickets (since 1.15; "project events" before): anything that needs people to act, about a project, a robot,
  // equipment, an asset, a stock item, a client, or nothing in particular. Everyone raises and reads them.
  'tickets.view': ALL,                                // read every ticket, post updates and photos, tag people
  'tickets.create': ALL,                              // raise a ticket
  'tickets.assign': ['founder', 'lead'],              // pick the person in charge and the team, on any ticket (HR too, see below)
  'tickets.delete': ['founder'],
  // website enquiries (customer contact details)
  'enquiries.view': ['founder', 'lead'],
  'enquiries.edit': ['founder', 'lead'],
  'enquiries.delete': ['founder'],
  // bug reports and releases of the two apps
  'bugs.view': ['founder', 'lead', 'employee', 'intern'],
  'bugs.comment': ['founder', 'lead', 'employee', 'intern'],
  'bugs.triage': ['founder', 'lead'],              // change anything, and give a bug to someone to fix (HR too)
  'releases.publish': ['founder', 'lead'],
  // client updates (since 1.20): send WhatsApp / email updates with photos to a client's POC or owner from any
  // record, and keep saved recipient groups. The team of a project may also send on that project's records
  // (see src/clientUpdates.js); everyone who can open a record sees what was sent on it.
  'updates.send': ['founder', 'lead'],
  'apps.manage': ['founder'],
};

// HR has every power a founder has: wherever the table says founder, HR may do it too.
for (const list of Object.values(PERMISSIONS)) if (list.includes('founder') && !list.includes('hr')) list.push('hr');

/** An employee who was given lead powers (see the top of this file). */
const hasLeadPowers = (user) => !!user && user.role === 'employee' && !!user.leadPowers;
/** The roles whose permissions this person has: their own, plus lead for an employee with lead powers. */
const rolesOf = (user) => (!user ? [] : hasLeadPowers(user) ? ['employee', 'lead'] : [user.role]);

const can = (user, perm) => !!user && user.active !== false
  && (user.role === SUPERUSER ? perm in PERMISSIONS : rolesOf(user).some((r) => (PERMISSIONS[perm] || []).includes(r)));
/** Every permission of a person (a user object) or of a role (a string). */
const permissionsOf = (who) => {
  const roles = typeof who === 'string' ? [who] : rolesOf(who);
  return Object.keys(PERMISSIONS).filter((p) => roles.includes(SUPERUSER) || PERMISSIONS[p].some((r) => roles.includes(r)));
};
/** The top of the company: founders, HR (same powers as a founder) and the super user. */
const isTop = (user) => !!user && (user.role === 'founder' || user.role === 'hr' || user.role === SUPERUSER);
/** Founders (and the super user) are always present: no check-in, no attendance record. */
const tracksAttendance = (user) => !!user && !NO_ATTENDANCE.includes(user.role) && user.role !== SUPERUSER;

module.exports = { ROLES, ROLE_LABELS, PERMISSIONS, SUPERUSER, NO_ATTENDANCE, can, permissionsOf, isTop, hasLeadPowers, rolesOf, tracksAttendance };
