import { isAttributeModelResponse } from '@demandpro/domain';
import { useMemo } from 'react';
import { Link, useParams } from 'react-router';
import { AttributeValuesCard } from '../components/attribute_values_card';
import { AttributeValuesImportCard } from '../components/attribute_values_import_card';
import { CodeBadge } from '../components/code_badge';
import { ErrorPage } from '../components/error_page';
import { PageContainer } from '../components/page_container';
import { PageHeader } from '../components/page_header';
import { PageSkeleton } from '../components/page_skeleton';
import { useAdminModel, useAttributeMembers } from './admin_model';
import { decodeMainItems } from './main_items';
import { MissingObject } from './missing_object';

/**
 * `/admin/dimensions/:dimensionId/attributes/:attributeId` (UI spec §10.10): the value list of
 * one attribute, with its codes, descriptions and the main items that use each value, and the
 * import of a value file. Only on the attribute model; the admin guard keeps planners out.
 */
export function AttributeValuesPage() {
  const { dimensionId = '', attributeId = '' } = useParams();
  const model = useAdminModel();
  if (model.isPending) {
    return (
      <PageContainer width="wide">
        <PageSkeleton label="Loading values" shape="table" />
      </PageContainer>
    );
  }
  if (model.isError) {
    return (
      <PageContainer width="wide">
        <ErrorPage
          title="The values could not be loaded"
          error={model.error}
          onRetry={() => void model.refetch()}
          retrying={model.isFetching}
        />
      </PageContainer>
    );
  }
  const dimension = isAttributeModelResponse(model.data)
    ? model.data.dimensions.find((candidate) => candidate.id === dimensionId)
    : undefined;
  if (dimension === undefined || dimension.kind === 'time') {
    return (
      <MissingObject
        title="Dimension not found"
        backTo="/admin/dimensions"
        backLabel="Back to dimensions"
      />
    );
  }
  if (!dimension.attributes.some((attribute) => attribute.id === attributeId)) {
    return (
      <MissingObject
        title="Attribute not found"
        backTo={`/admin/dimensions/${encodeURIComponent(dimension.id)}`}
        backLabel={`Back to ${dimension.name}`}
      />
    );
  }
  return <Values dimension={dimension} attributeId={attributeId} />;
}

function Values({
  dimension,
  attributeId,
}: {
  dimension: Parameters<typeof AttributeValuesCard>[0]['dimension'];
  attributeId: string;
}) {
  const members = useAttributeMembers(dimension.id);
  const mainItems = useMemo(
    () => (members.data === undefined ? undefined : decodeMainItems(members.data)),
    [members.data],
  );
  const attribute = mainItems?.attributes.find((candidate) => candidate.id === attributeId);
  const named = dimension.attributes.find((candidate) => candidate.id === attributeId);
  const title = `${named?.name ?? 'Attribute'} values`;

  if (members.isError) {
    return (
      <PageContainer width="wide">
        <PageHeader title={title} />
        <ErrorPage
          title="The values could not be loaded"
          error={members.error}
          onRetry={() => void members.refetch()}
          retrying={members.isFetching}
        />
      </PageContainer>
    );
  }
  if (mainItems === undefined || attribute === undefined) {
    return (
      <PageContainer width="wide">
        <PageHeader title={title} />
        <PageSkeleton label="Loading values" shape="table" />
      </PageContainer>
    );
  }
  return (
    <PageContainer width="wide">
      <PageHeader
        title={title}
        badges={<CodeBadge code={attribute.code} />}
        description={
          <>
            Attribute of{' '}
            <Link
              to={`/admin/dimensions/${encodeURIComponent(dimension.id)}`}
              className="underline"
            >
              {dimension.name}
            </Link>
          </>
        }
      />
      <AttributeValuesCard dimension={dimension} attribute={attribute} mainItems={mainItems} />
      <AttributeValuesImportCard dimension={dimension} attribute={attribute} />
    </PageContainer>
  );
}
