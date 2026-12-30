'use client';

/**
 * The install dialog's "Connect to": the connections the install can make right away with the apps already on the
 * box, both ways (`connectNow` of `GET /api/market/app/<id>/connections`, sent to administrators only). One switch
 * per connection, on unless the owner turned its suggestion down before or the app marks it `off_at_install`; the
 * ticked ones go with the install request (`connections`) and are made once the app is installed. Nothing is shown
 * when there is nothing to connect.
 */

import { useTranslations } from 'next-intl';
import { Switch } from '@/components/ui/switch';
import type { InstallConnectionOffer } from '@/lib/bridges/suggestions';

export type ConnectChoices = Record<string, boolean>;

const keyOf = (offer: { from: string; to: string }) => `${offer.from}>${offer.to}`;

/** Whether an offered connection starts on: not one the owner dismissed before, nor one its app marks as off. */
const startsOn = (offer: InstallConnectionOffer) => !offer.dismissed && !offer.offAtInstall;

/** The switches as the dialog opens. */
export function defaultConnectChoices(offers: InstallConnectionOffer[] | undefined): ConnectChoices {
  return Object.fromEntries((offers ?? []).map((offer) => [keyOf(offer), startsOn(offer)]));
}

/** The pairs to send with the install: the offered ones switched on. Undefined when none was offered. */
export function tickedConnections(
  offers: InstallConnectionOffer[] | undefined, choices: ConnectChoices,
): Array<{ from: string; to: string }> | undefined {
  if (!offers?.length) return undefined;
  return offers.filter((offer) => choices[keyOf(offer)] ?? startsOn(offer)).map(({ from, to }) => ({ from, to }));
}

export function InstallConnections({ offers, choices, onChange, appId, appName }: {
  offers: InstallConnectionOffer[] | undefined;
  choices: ConnectChoices;
  onChange: (choices: ConnectChoices) => void;
  /** The app being installed, and the name the dialog gives it now. */
  appId: string;
  appName: string;
}) {
  const t = useTranslations('marketStore');
  const tInterface = useTranslations('interface');
  if (!offers?.length) return null;
  const name = (id: string, given: string) => id === appId ? appName : given;
  return (
    <section aria-labelledby="install-connect" className="settings-section">
      <h3 id="install-connect" className="settings-section-title">{t('install.connectTitle')}</h3>
      <p className="text-[13px] leading-relaxed text-muted-foreground">{t('install.connectHint')}</p>
      <ul className="settings-group">
        {offers.map((offer) => {
          const key = keyOf(offer);
          const from = name(offer.from, offer.fromName);
          const to = name(offer.to, offer.toName);
          const label = tInterface('m7b02fe45a8ef', { from, to });
          const checked = choices[key] ?? startsOn(offer);
          return (
            <li key={key} className="settings-item">
              <span className="settings-item-text">
                <span className="settings-item-label [overflow-wrap:anywhere]">{label}</span>
                <span className="settings-item-hint">
                  {offer.description || t('install.connectNoDescription', { from, to })}
                  {/* On lines of their own: an app's description has no full stop. */}
                  {offer.offAtInstall && <span className="block">{t('install.connectOffAtInstall', { from, to })}</span>}
                  {offer.dismissed && <span className="block">{t('install.connectDismissed')}</span>}
                </span>
              </span>
              <Switch className="shrink-0" checked={checked} aria-label={label}
                onCheckedChange={(value) => onChange({ ...choices, [key]: value })} />
            </li>
          );
        })}
      </ul>
    </section>
  );
}
