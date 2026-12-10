const ITEMS = [
  { key: 'overview',  label: 'Overview',       icon: '▦', href: '/admin',           roles: ['uploader', 'reviewer', 'manager', 'checker'], ready: true },
  { key: 'catalog',   label: 'Catalog',        icon: '⌘', href: '/admin/catalog',   roles: ['uploader', 'manager'], ready: true },
  { key: 'papers',    label: 'Papers',         icon: '▤', href: '/admin/papers',    roles: ['uploader', 'manager'], ready: true },
  { key: 'pdf-check', label: 'PDF Check',      icon: '✓', href: '/admin/pdf-check', roles: ['reviewer', 'manager'], ready: true },
  { key: 'questions', label: 'Question Check', icon: '?', href: '/admin/questions', roles: ['checker'], ready: true },
  { key: 'publish',   label: 'Publish',        icon: '⇧', href: '/admin/publish',   roles: ['reviewer', 'manager'], ready: true },
  { key: 'pricing',   label: 'Pricing',        icon: '¢', href: '/admin/pricing',   roles: ['manager'], ready: true },
  { key: 'team',      label: 'Team',           icon: '♙', href: '/admin/team',      roles: ['manager'], ready: true },
  { key: 'sales',     label: 'Sales',          icon: '$', href: '/admin/sales',     roles: ['manager'] }
];

function navFor(role) {
  return ITEMS
    .filter((i) => i.roles.includes(role))
    .map((i) => ({ key: i.key, label: i.label, icon: i.icon, href: i.href, ready: !!i.ready }));
}

module.exports = { navFor };