import { Diamond } from 'lucide-react';
import { Link } from 'react-router';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { LOGIN_PATH } from '../api/api_client';

/**
 * `/signed-out`: where sign out lands. A centred card with the Google button and links to the
 * legal pages (UI spec 3.4). Public: no health gate, no session, no API call.
 */
export function SignedOutPage() {
  return (
    <div className="grid min-h-svh place-items-center bg-background p-4 text-foreground">
      <Card className="w-full max-w-sm">
        <CardHeader className="text-center">
          <Diamond aria-hidden="true" className="mx-auto size-8 text-primary" />
          <CardTitle className="text-xl">
            <h1>DemandPro</h1>
          </CardTitle>
          <CardDescription>You are signed out. Sign in with Google to continue.</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4">
          <Button asChild size="lg">
            <a href={LOGIN_PATH}>Sign in with Google</a>
          </Button>
          <p className="text-center text-xs text-muted-foreground">
            By signing in you agree to the{' '}
            <Link to="/terms" className="underline underline-offset-4">
              Terms of Service
            </Link>{' '}
            and the{' '}
            <Link to="/privacy" className="underline underline-offset-4">
              Privacy Policy
            </Link>
            .
          </p>
        </CardContent>
      </Card>
    </div>
  );
}
