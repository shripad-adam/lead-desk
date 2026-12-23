// Who can see which leads.
//   admin   - every lead
//   manager - every lead in their team
//   member  - leads in their team that are assigned to them or unassigned
export function leadScope(user) {
  if (!user) return { where: '1 = 0', params: [] };
  if (user.role === 'admin') return { where: '1 = 1', params: [] };
  if (!user.team) return { where: '1 = 0', params: [] };
  if (user.role === 'manager') {
    return { where: 'leads.team = ?', params: [user.team] };
  }
  if (user.role === 'member') {
    return {
      where: 'leads.team = ? AND (leads.owner_id = ? OR leads.owner_id IS NULL)',
      params: [user.team, user.id],
    };
  }
  return { where: '1 = 0', params: [] };
}
