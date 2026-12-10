const AREAS = [
  'Dimensions and members',
  'Time',
  'Cubes and intersections',
  'Measures',
  'Worksheets',
  'Scenarios',
] as const;

export function AdminPage() {
  return (
    <section aria-labelledby="admin-heading">
      <h2 id="admin-heading">Model administration</h2>
      <p role="note">The admin screens are coming soon. They will cover:</p>
      <ul>
        {AREAS.map((area) => (
          <li key={area}>{area}</li>
        ))}
      </ul>
    </section>
  );
}
