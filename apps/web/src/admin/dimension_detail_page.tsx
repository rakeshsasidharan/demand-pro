import { isAttributeModelResponse } from '@demandpro/domain';
import { useParams } from 'react-router';
import { AttributeDimensionDetail } from '../components/attribute_dimension_detail';
import { ErrorPage } from '../components/error_page';
import { NotConverted } from '../components/not_converted';
import { PageContainer } from '../components/page_container';
import { PageSkeleton } from '../components/page_skeleton';
import { useAdminModel } from './admin_model';

/**
 * `/admin/dimensions/:dimensionId` (UI spec §10.10): the Attributes, Members and Import tabs of a
 * standard dimension, or the read-only levels of time (D27). The open tab is kept in the URL
 * (`?tab=members`), so it survives a reload and can be linked to.
 */
export function DimensionDetailPage() {
  const { dimensionId = '' } = useParams();
  const model = useAdminModel();
  if (model.isPending) {
    return (
      <PageContainer width="wide">
        <PageSkeleton label="Loading dimension" />
      </PageContainer>
    );
  }
  if (model.isError) {
    return (
      <PageContainer width="wide">
        <ErrorPage
          title="The dimension could not be loaded"
          error={model.error}
          onRetry={() => void model.refetch()}
          retrying={model.isFetching}
        />
      </PageContainer>
    );
  }
  if (!isAttributeModelResponse(model.data)) {
    return (
      <PageContainer width="wide">
        <NotConverted title="This dimension cannot open yet" opens="Dimensions" />
      </PageContainer>
    );
  }
  return (
    <AttributeDimensionDetail key={dimensionId} model={model.data} dimensionId={dimensionId} />
  );
}
