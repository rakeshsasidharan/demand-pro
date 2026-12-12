import { Link } from 'react-router';
import { Card, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';

const AREAS = [
  {
    to: '/admin/dimensions',
    label: 'Dimensions and members',
    hint: 'Hierarchies and their members',
  },
  { to: '/admin/time', label: 'Time', hint: 'Calendar, horizon and closed periods' },
  { to: '/admin/cubes', label: 'Cubes and intersections', hint: 'Which dimensions combine' },
  { to: '/admin/measures', label: 'Measures', hint: 'Definitions and aggregation rules' },
  { to: '/admin/worksheets', label: 'Worksheets', hint: 'Layouts planners work in' },
  { to: '/admin/scenarios', label: 'Scenarios', hint: 'Plan versions to compare' },
] as const;

export function AdminPage() {
  return (
    <section aria-labelledby="admin-heading">
      <h2 id="admin-heading">Model administration</h2>
      <ul
        aria-label="Admin areas"
        className="grid list-none gap-3 pl-0 sm:grid-cols-2 lg:grid-cols-3"
      >
        {AREAS.map((area) => (
          <li key={area.to}>
            <Link to={area.to} className="block no-underline">
              <Card className="h-full transition-colors hover:bg-accent/50">
                <CardHeader>
                  <CardTitle>{area.label}</CardTitle>
                  <CardDescription>{area.hint}</CardDescription>
                </CardHeader>
              </Card>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
