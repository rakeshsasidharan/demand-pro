import { isAttributeModelResponse } from '@demandpro/domain';
import { AttributeDimensionList } from '../components/attribute_dimension_list';
import { ErrorPage } from '../components/error_page';
import { NotConverted } from '../components/not_converted';
import { PageContainer } from '../components/page_container';
import { PageSkeleton } from '../components/page_skeleton';
import { useAdminModel } from './admin_model';

/** `/admin/dimensions`: every dimension in a `DataTable`, created in a `Dialog` (UI spec §10.10). */
export function DimensionsPage() {
  const query = useAdminModel();

  if (query.isPending) {
    return (
      <PageContainer>
        <PageSkeleton label="Loading dimensions" />
      </PageContainer>
    );
  }
  if (query.isError) {
    return (
      <PageContainer>
        <ErrorPage
          title="Dimensions could not be loaded"
          error={query.error}
          onRetry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      </PageContainer>
    );
  }
  if (!isAttributeModelResponse(query.data)) {
    return (
      <PageContainer>
        <NotConverted title="Dimensions cannot open yet" opens="Dimensions" />
      </PageContainer>
    );
  }
  return <AttributeDimensionList model={query.data} />;
}
