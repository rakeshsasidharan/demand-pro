import { useQuery } from '@tanstack/react-query';
import { Diamond, GitBranch, Table2 } from 'lucide-react';
import { Link, matchPath, useLocation } from 'react-router';
import { useEndpoints } from '../api/api_context';
import { Badge } from '@/components/ui/badge';
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
  SidebarRail,
  useSidebar,
} from '@/components/ui/sidebar';
import { useIsAdmin, useSession } from '../session/session';
import {
  MANAGE_WORKSHEETS_PATH,
  NEW_SCENARIO_PATH,
  SCENARIOS_PATH,
  builtAdminItems,
  isAdminItemActive,
  isAtOrBelow,
} from '../shell/admin_nav';
import { useRecentWorksheetIds } from '../shell/recent_worksheets';
import { NavUser } from './nav_user';

export interface AppSidebarProps {
  onSignOut: () => void;
}

/** The shadcn Sidebar of the app shell (UI spec 3.1, tech spec D20). */
export function AppSidebar({ onSignOut }: AppSidebarProps) {
  const session = useSession();
  const isAdmin = useIsAdmin();
  const endpoints = useEndpoints();
  const { pathname, search } = useLocation();
  const { isMobile, setOpenMobile } = useSidebar();
  const recentIds = useRecentWorksheetIds();

  const environment = useQuery({
    queryKey: ['environment'],
    queryFn: ({ signal }) => endpoints.environment(signal),
    staleTime: Infinity,
    retry: false,
  });
  const worksheets = useQuery({
    queryKey: ['worksheets'],
    queryFn: ({ signal }) => endpoints.worksheets(signal),
  });

  const names = new Map((worksheets.data ?? []).map((worksheet) => [worksheet.id, worksheet.name]));
  const recent = recentIds.flatMap((id) => {
    const name = names.get(id);
    return name === undefined ? [] : [{ id, name }];
  });
  const activeWorksheetId = matchPath('/worksheets/:worksheetId', pathname)?.params.worksheetId;
  const manageWorksheetsActive = isAtOrBelow(MANAGE_WORKSHEETS_PATH, pathname);
  const scenariosActive = isAtOrBelow(SCENARIOS_PATH, pathname);
  const newScenarioActive = scenariosActive && new URLSearchParams(search).has('new');
  const environmentName = environment.data;
  const closeOnNavigate = () => {
    if (isMobile) {
      setOpenMobile(false);
    }
  };

  return (
    <Sidebar collapsible="icon">
      <SidebarHeader>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton size="lg" asChild tooltip="DemandPro">
              <Link to="/" onClick={closeOnNavigate}>
                <span
                  data-testid="sidebar-logo"
                  className="flex aspect-square size-8 shrink-0 items-center justify-center rounded-lg bg-sidebar-primary text-sidebar-primary-foreground"
                >
                  <Diamond aria-hidden="true" className="size-4" />
                </span>
                <span className="flex min-w-0 flex-1 items-center gap-2">
                  <span className="text-base font-semibold">DemandPro</span>
                  {environmentName !== undefined && environmentName !== 'prod' ? (
                    <Badge variant="outline" data-testid="environment-badge">
                      {environmentName}
                    </Badge>
                  ) : null}
                </span>
              </Link>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>
      <SidebarContent>
        <nav aria-label="Primary" className="contents">
          {isAdmin ? (
            <SidebarGroup>
              <SidebarGroupLabel>Admin</SidebarGroupLabel>
              <SidebarGroupContent>
                <SidebarMenu aria-label="Admin">
                  {builtAdminItems().map((item) => (
                    <SidebarMenuItem key={item.to}>
                      <SidebarMenuButton
                        asChild
                        tooltip={item.label}
                        isActive={isAdminItemActive(item, pathname)}
                      >
                        <Link
                          to={item.to}
                          aria-current={isAdminItemActive(item, pathname) ? 'page' : undefined}
                          onClick={closeOnNavigate}
                        >
                          <item.icon aria-hidden="true" />
                          <span>{item.label}</span>
                        </Link>
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                  ))}
                </SidebarMenu>
              </SidebarGroupContent>
            </SidebarGroup>
          ) : null}
          <SidebarGroup>
            <SidebarGroupLabel>Planning</SidebarGroupLabel>
            <SidebarGroupContent>
              <SidebarMenu aria-label="Planning">
                <SidebarMenuItem>
                  <SidebarMenuButton asChild tooltip="Worksheets" isActive={pathname === '/'}>
                    <Link to="/" onClick={closeOnNavigate}>
                      <Table2 aria-hidden="true" />
                      <span>Worksheets</span>
                    </Link>
                  </SidebarMenuButton>
                  <SidebarMenuSub aria-label="Recent worksheets">
                    {recent.map((worksheet) => (
                      <SidebarMenuSubItem key={worksheet.id}>
                        <SidebarMenuSubButton asChild isActive={worksheet.id === activeWorksheetId}>
                          <Link
                            to={`/worksheets/${encodeURIComponent(worksheet.id)}`}
                            aria-current={worksheet.id === activeWorksheetId ? 'page' : undefined}
                            onClick={closeOnNavigate}
                          >
                            <span>{worksheet.name}</span>
                          </Link>
                        </SidebarMenuSubButton>
                      </SidebarMenuSubItem>
                    ))}
                    <SidebarMenuSubItem>
                      <SidebarMenuSubButton asChild>
                        <Link to="/" onClick={closeOnNavigate}>
                          <span>All worksheets</span>
                        </Link>
                      </SidebarMenuSubButton>
                    </SidebarMenuSubItem>
                    {isAdmin ? (
                      <SidebarMenuSubItem>
                        <SidebarMenuSubButton asChild isActive={manageWorksheetsActive}>
                          <Link
                            to={MANAGE_WORKSHEETS_PATH}
                            aria-current={manageWorksheetsActive ? 'page' : undefined}
                            onClick={closeOnNavigate}
                          >
                            <span>Manage worksheets</span>
                          </Link>
                        </SidebarMenuSubButton>
                      </SidebarMenuSubItem>
                    ) : null}
                  </SidebarMenuSub>
                </SidebarMenuItem>
                {isAdmin ? (
                  <SidebarMenuItem>
                    <SidebarMenuButton asChild tooltip="Scenarios" isActive={scenariosActive}>
                      <Link
                        to={SCENARIOS_PATH}
                        aria-current={scenariosActive && !newScenarioActive ? 'page' : undefined}
                        onClick={closeOnNavigate}
                      >
                        <GitBranch aria-hidden="true" />
                        <span>Scenarios</span>
                      </Link>
                    </SidebarMenuButton>
                    <SidebarMenuSub aria-label="Scenario links">
                      <SidebarMenuSubItem>
                        <SidebarMenuSubButton
                          asChild
                          isActive={scenariosActive && !newScenarioActive}
                        >
                          <Link to={SCENARIOS_PATH} onClick={closeOnNavigate}>
                            <span>All scenarios</span>
                          </Link>
                        </SidebarMenuSubButton>
                      </SidebarMenuSubItem>
                      <SidebarMenuSubItem>
                        <SidebarMenuSubButton asChild isActive={newScenarioActive}>
                          <Link
                            to={NEW_SCENARIO_PATH}
                            aria-current={newScenarioActive ? 'page' : undefined}
                            onClick={closeOnNavigate}
                          >
                            <span>New scenario</span>
                          </Link>
                        </SidebarMenuSubButton>
                      </SidebarMenuSubItem>
                    </SidebarMenuSub>
                  </SidebarMenuItem>
                ) : null}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        </nav>
      </SidebarContent>
      <SidebarFooter>
        <NavUser email={session.email} role={session.role} onSignOut={onSignOut} />
      </SidebarFooter>
      <SidebarRail />
    </Sidebar>
  );
}
