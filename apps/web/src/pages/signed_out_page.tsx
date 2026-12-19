import { CenteredPage, LegalLinks, StatusCard } from '../components/status_card';
import { Button } from '@/components/ui/button';
import { LOGIN_PATH } from '../api/api_client';

/**
 * `/signed-out`: where sign out lands. A centred card with the Google button and the legal links
 * under it (UI spec §3.4, §10.10). Public: no health gate, no session, no API call.
 */
export function SignedOutPage() {
  return (
    <CenteredPage fullScreen>
      <StatusCard
        title="DemandPro"
        description="You are signed out. Sign in with Google to continue."
      >
        <Button asChild>
          <a href={LOGIN_PATH}>Sign in with Google</a>
        </Button>
      </StatusCard>
      <LegalLinks agreement />
    </CenteredPage>
  );
}
