import { Route, Routes } from 'react-router';
import { AttributeValuesPage } from './admin/attribute_values_page';
import { CubeDetailPage } from './admin/cube_detail_page';
import { CubesPage } from './admin/cubes_page';
import { DimensionDetailPage } from './admin/dimension_detail_page';
import { DimensionsPage } from './admin/dimensions_page';
import { WorksheetFormPage } from './admin/worksheet_form_page';
import { WorksheetsAdminPage } from './admin/worksheets_page';
import { MeasureFormPage } from './admin/measure_form_page';
import { MeasuresPage } from './admin/measures_page';
import { ReasonCodesPage } from './admin/reason_codes_page';
import { ScenariosPage } from './admin/scenarios_page';
import { TimePage } from './admin/time_page';
import { AdminGuard } from './components/admin_guard';
import { AppShell } from './components/app_shell';
import { AdminPage } from './pages/admin_page';
import { NotFoundPage } from './pages/not_found_page';
import { WorksheetListPage } from './pages/worksheet_list_page';
import { WorksheetPage } from './pages/worksheet_page';

export function AppRoutes() {
  return (
    <Routes>
      <Route element={<AppShell />}>
        <Route index element={<WorksheetListPage />} />
        <Route path="worksheets/:worksheetId" element={<WorksheetPage />} />
        <Route path="admin" element={<AdminGuard />}>
          <Route index element={<AdminPage />} />
          <Route path="cubes" element={<CubesPage />} />
          <Route path="cubes/:cubeId" element={<CubeDetailPage />} />
          <Route path="measures" element={<MeasuresPage />} />
          <Route path="measures/new" element={<MeasureFormPage />} />
          <Route path="measures/:measureId" element={<MeasureFormPage />} />
          <Route path="worksheets" element={<WorksheetsAdminPage />} />
          <Route path="worksheets/new" element={<WorksheetFormPage />} />
          <Route path="worksheets/:worksheetId" element={<WorksheetFormPage />} />
          <Route path="scenarios" element={<ScenariosPage />} />
          <Route path="reason-codes" element={<ReasonCodesPage />} />
          <Route path="time" element={<TimePage />} />
          <Route path="dimensions" element={<DimensionsPage />} />
          <Route path="dimensions/:dimensionId" element={<DimensionDetailPage />} />
          <Route
            path="dimensions/:dimensionId/attributes/:attributeId"
            element={<AttributeValuesPage />}
          />
        </Route>
        <Route path="*" element={<NotFoundPage />} />
      </Route>
    </Routes>
  );
}
