const ITEMS = [
  { key: 'overview',  label: 'Overview',  href: '/admin',          roles: ['uploader', 'reviewer', 'manager'], ready: true },
  { key: 'catalog',   label: 'Catalog',   href: '/admin/catalog',  roles: ['uploader', 'manager'], ready: true },
  { key: 'papers',    label: 'Papers',    href: '/admin/papers',   roles: ['uploader', 'manager'] },
  { key: 'pdf-check', label: 'PDF Check', href: '/admin/pdf-check', roles: ['reviewer', 'manager'] },
  { key: 'publish',   label: 'Publish',   href: '/admin/publish',  roles: ['reviewer', 'manager'] },
  { key: 'team',      label: 'Team',      href: '/admin/team',     roles: ['manager'] },
  { key: 'sales',     label: 'Sales',     href: '/admin/sales',    roles: ['manager'] }
];

function navFor(role) {
  return ITEMS
    .filter((i) => i.roles.includes(role))
    .map((i) => ({ key: i.key, label: i.label, href: i.href, ready: !!i.ready }));
}

module.exports = { navFor };