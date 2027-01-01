import { useQuery } from '@tanstack/react-query';
import { Fragment, useState } from 'react';
import { Link, Outlet, useLocation } from 'react-router';
import { useEndpoints } from '../api/api_context';
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from '@/components/ui/breadcrumb';
import { Separator } from '@/components/ui/separator';
import { SidebarInset, SidebarProvider, SidebarTrigger } from '@/components/ui/sidebar';
import { TooltipProvider } from '@/components/ui/tooltip';
import { ADMIN_MODEL_KEY, ADMIN_WORKSHEETS_KEY } from '../admin/admin_model';
import { browserNavigation } from '../shell/browser_navigation';
import { breadcrumbsFor, type CrumbNames } from '../shell/breadcrumbs';
import { PageActionsProvider, PageActionsSlot } from '../shell/page_actions';
import { readSidebarCookie } from '../shell/sidebar_cookie';
import { AppSidebar } from './app_sidebar';

/** Where the browser goes after signing out; the auth Lambda redirects here too. */
export const SIGNED_OUT_PATH = '/signed-out';

function useCrumbNames(pathname: string): CrumbNames {
  const endpoints = useEndpoints();
  const worksheetId = /^\/worksheets\/([^/]+)$/.exec(pathname)?.[1];
  const needsModel =
    /^\/admin\/(dimensions|cubes|measures|worksheets)\/[^/]+$/.test(pathname) ||
    /^\/admin\/dimensions\/[^/]+\/attributes\/[^/]+$/.test(pathname);
  const worksheet = useQuery({
    queryKey: ['worksheet', worksheetId === undefined ? '' : decodeURIComponent(worksheetId)],
    queryFn: ({ signal }) => endpoints.anyWorksheet(decodeURIComponent(worksheetId ?? ''), signal),
    enabled: worksheetId !== undefined,
  });
  const model = useQuery({
    // The admin pages read the model in either format (tech spec §8.1), and so do their crumbs.
    queryKey: ADMIN_MODEL_KEY,
    queryFn: ({ signal }) => endpoints.anyModel(signal),
    enabled: needsModel,
  });
  const adminWorksheets = useQuery({
    queryKey: ADMIN_WORKSHEETS_KEY,
    queryFn: ({ signal }) => endpoints.anyWorksheets(signal),
    enabled: /^\/admin\/worksheets\/[^/]+$/.test(pathname),
  });
  return {
    worksheet: (id) => (worksheet.data?.id === id ? worksheet.data.name : undefined),
    dimension: (id) => model.data?.dimensions.find((item) => item.id === id)?.name,
    attribute: (dimensionId, attributeId) => {
      const dimension = model.data?.dimensions.find((item) => item.id === dimensionId);
      return dimension !== undefined && 'attributes' in dimension
        ? dimension.attributes.find((item) => item.id === attributeId)?.name
        : undefined;
    },
    cube: (id) => model.data?.cubes.find((item) => item.id === id)?.name,
    measure: (id) => model.data?.measures.find((item) => item.id === id)?.name,
    adminWorksheet: (id) => adminWorksheets.data?.find((item) => item.id === id)?.name,
  };
}

/** Sidebar, sticky top bar with breadcrumb and page actions, and the main landmark (UI spec 3). */
export function AppShell() {
  const endpoints = useEndpoints();
  const { pathname } = useLocation();
  const names = useCrumbNames(pathname);
  const crumbs = breadcrumbsFor(pathname, names);
  const [sidebarOpen] = useState(readSidebarCookie);

  function signOut(): void {
    void endpoints
      .signOut()
      .catch(() => undefined)
      .finally(() => browserNavigation.assign(SIGNED_OUT_PATH));
  }

  return (
    <TooltipProvider>
      <SidebarProvider defaultOpen={sidebarOpen}>
        <AppSidebar onSignOut={signOut} />
        {/* The registry SidebarInset is the main landmark; the top bar sits inside it. */}
        <SidebarInset aria-label="Demand planning workspace" className="min-w-0">
          <PageActionsProvider>
            <header className="sticky top-0 z-10 flex h-12 shrink-0 items-center gap-2 border-b bg-background px-4">
              <SidebarTrigger className="-ml-1" />
              <Separator orientation="vertical" className="mr-2 data-[orientation=vertical]:h-4" />
              {/* One line: a long name truncates (UI spec §10.3) and the full text is its title. */}
              <Breadcrumb className="min-w-0">
                <BreadcrumbList className="flex-nowrap">
                  {crumbs.map((crumb, index) => (
                    <Fragment key={`${index}-${crumb.label}`}>
                      {index > 0 ? <BreadcrumbSeparator /> : null}
                      <BreadcrumbItem className="min-w-0">
                        {crumb.to === undefined ? (
                          <BreadcrumbPage className="truncate" title={crumb.label}>
                            {crumb.label}
                          </BreadcrumbPage>
                        ) : (
                          <BreadcrumbLink asChild>
                            <Link to={crumb.to}>{crumb.label}</Link>
                          </BreadcrumbLink>
                        )}
                      </BreadcrumbItem>
                    </Fragment>
                  ))}
                </BreadcrumbList>
              </Breadcrumb>
              <PageActionsSlot className="ml-auto flex items-center gap-2" />
            </header>
            {/* A page rebuilt on PageContainer brings its own padding (UI spec §10.2). */}
            <div className="page-content flex-1 p-4 has-[>[data-slot=page-container]]:p-0">
              <Outlet />
            </div>
          </PageActionsProvider>
        </SidebarInset>
      </SidebarProvider>
    </TooltipProvider>
  );
}
