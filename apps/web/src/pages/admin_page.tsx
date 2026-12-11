import { Link } from 'react-router';

const AREAS = [
  { to: '/admin/dimensions', label: 'Dimensions and members' },
  { to: '/admin/time', label: 'Time' },
  { to: '/admin/cubes', label: 'Cubes and intersections' },
  { to: '/admin/measures', label: 'Measures' },
  { to: '/admin/worksheets', label: 'Worksheets' },
  { to: '/admin/scenarios', label: 'Scenarios' },
] as const;

export function AdminPage() {
  return (
    <section aria-labelledby="admin-heading">
      <h2 id="admin-heading">Model administration</h2>
      <ul aria-label="Admin areas">
        {AREAS.map((area) => (
          <li key={area.to}>
            <Link to={area.to}>{area.label}</Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
