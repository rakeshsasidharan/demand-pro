import { Link } from 'react-router';

const COMING_SOON = ['Time', 'Cubes and intersections', 'Worksheets', 'Scenarios'] as const;

export function AdminPage() {
  return (
    <section aria-labelledby="admin-heading">
      <h2 id="admin-heading">Model administration</h2>
      <ul aria-label="Admin areas">
        <li>
          <Link to="/admin/dimensions">Dimensions and members</Link>
        </li>
        <li>
          <Link to="/admin/time">Time</Link>
        </li>
        <li>
          <Link to="/admin/cubes">Cubes and intersections</Link>
        </li>
        <li>
          <Link to="/admin/measures">Measures</Link>
        </li>
      </ul>
      <p role="note">The other admin screens are coming soon. They will cover:</p>
      <ul>
        {COMING_SOON.map((area) => (
          <li key={area}>{area}</li>
        ))}
      </ul>
    </section>
  );
}
