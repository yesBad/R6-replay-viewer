/** First-run screen (FROZEN export; unit 20 owns). SCAFFOLD: asset status + continue. */
import { useAssetStatus } from '../../data';
import { navigate } from '../../screens';
import { Button, Panel } from '../../ui';

export function FirstRunScreen() {
  const { data: status } = useAssetStatus();
  return (
    <div className="flex h-full items-center justify-center" data-testid="first-run" data-ready="true">
      <Panel title="Welcome" className="w-[520px]">
        <p className="mb-4 text-muted">
          Game assets are extracted locally from your installation the first time they are needed.
        </p>
        <pre className="mb-4 max-h-40 overflow-auto text-xs text-slate">
          {JSON.stringify(status ?? {}, null, 1)}
        </pre>
        <Button variant="primary" onClick={() => navigate('library')}>
          Continue
        </Button>
      </Panel>
    </div>
  );
}
