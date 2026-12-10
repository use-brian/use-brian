"use client";

/** One navigation home for the directory and access administration. Section
 * navigation lives in the sidebar panel and the top bar, never in the page.
 * [COMP:app-web/organization-chart] */
import {useWorkspaceAccessMode} from '@/components/context/mode-aware-context';
import { useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useT } from '@/lib/i18n/client';
import { useWorkspaceContext } from '@/lib/workspace-context';
import { deploymentCapabilities } from '@/lib/edition';
import { organizationHref, organizationSection } from '@/lib/organization-navigation';
import { DepartmentAssistantGroups } from './department-assistant-groups';
import { HomeDepartmentMemberPicker, PersonHomeDepartment } from './person-home-department';
import { OrganizationChartView } from './organization-chart';
import { OrganizationTopbar } from './organization-topbar';
import { OrganizationTopbarSlotProvider } from './organization-chrome';
import { TeamsContextSection } from '@/components/settings-modal/sections/context-scopes-section';
import { DepartmentAccessPanel, HomeDepartmentControls, HomeDepartmentSummary, warmDepartmentsSection } from '@/components/organization/department-access-panel';
import { WorkspaceMembersSection } from '@/components/settings-modal/workspace-sections';
import { WorkspaceAccessView } from '@/components/workspace-access/workspace-access';

export function OrganizationHub() {
  const { workspaceId, me, role } = useWorkspaceContext();
  const mode=useWorkspaceAccessMode();
  const params = useSearchParams();
  const router = useRouter();
  const t = useT().organization;
  const sharedLabel = useT().modeContext.shared;
  const section = organizationSection(params.get('section'));
  const memberId = section === 'people' ? params.get('member') : null;
  const [actionSlot, setActionSlot] = useState<HTMLElement | null>(null);
  // Departments renders its panels only once the registry gate has painted;
  // start their reads now, beside the registry, instead of after it.
  const summaryOnly = mode.readySimple && !mode.data?.canAdminister;
  useEffect(() => {
    if (section === 'departments' && !summaryOnly) warmDepartmentsSection(workspaceId, me.id);
  }, [section, summaryOnly, workspaceId, me.id]);
  return <div className="flex h-full min-h-0 min-w-0 flex-col">
    <OrganizationTopbar workspaceId={workspaceId} section={section} slotRef={setActionSlot} />
    <h1 className="sr-only">{t.title}</h1>
    <OrganizationTopbarSlotProvider value={actionSlot}>
      {/* pb-28 clears the floating "Ask anything" chat dock, as in Studio. */}
      <div key={`${workspaceId}:${me.id}:${section}`} className="min-h-0 min-w-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full min-w-0 max-w-7xl px-4 pb-28 pt-5 md:px-8">
          {section === 'structure' ? <OrganizationChartView /> :
            section === 'access' ? (summaryOnly ? <p className="text-sm text-muted-foreground">{sharedLabel}</p> : <WorkspaceAccessView selection={{kind:'requests'}} />) :
            section === 'departments' ? (summaryOnly ? <HomeDepartmentControls personalOnly /> :
              <div className="space-y-6">
                <TeamsContextSection home={{ summary: <HomeDepartmentSummary />, panel: <HomeDepartmentControls embedded memberManagement={<HomeDepartmentMemberPicker />} /> }}
                  renderAccessSettings={(id,panel)=>panel==='readers'?<DepartmentAccessPanel departmentId={id} />:<WorkspaceAccessView embedded selection={{kind:'department',id}}/>} />
                <DepartmentAssistantGroups />
              </div>) :
            <div className="space-y-4">
              {summaryOnly && !memberId && <HomeDepartmentControls personalOnly />}
              <WorkspaceMembersSection
                memberTarget={memberId ? { workspaceId, memberId } : undefined}
                clearMember={() => router.push(organizationHref(workspaceId, 'people'))}
                selectMember={id=>router.push(organizationHref(workspaceId,'people',id))}
                managementEnabled={deploymentCapabilities().teammateManagement}
                renderMemberAccess={member => <div className="space-y-4">
                  {role === 'owner' && <PersonHomeDepartment key={member.userId} personId={member.userId} />}
                  <WorkspaceAccessView embedded hideIdentity selection={{kind:'person',id:member.userId}}/>
                </div>} />
            </div>}
        </div>
      </div>
    </OrganizationTopbarSlotProvider>
  </div>;
}
