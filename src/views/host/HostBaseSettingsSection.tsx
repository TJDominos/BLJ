import React from 'react';
import { type TableSettings } from '@/store/gameStore';
import { systemConfig } from '@/config/systemConfig';
import { Input } from '@/components/ui/Input';
import { Copy } from 'lucide-react';

interface HostBaseSettingsSectionProps {
  settings: TableSettings;
  setSettings: React.Dispatch<React.SetStateAction<TableSettings>>;
  hasAttemptedSubmit: boolean;
  mockTableId: string;
  onCopyLink: (link: string) => void;
}

export function HostBaseSettingsSection({
  settings,
  setSettings,
  hasAttemptedSubmit,
  mockTableId,
  onCopyLink,
}: HostBaseSettingsSectionProps) {
  return (
    <div className="flex flex-col md:flex-row gap-6">
      <div className="flex-1 space-y-4">
        <div>
          <label className="text-xs font-semibold uppercase tracking-wider text-white/50 mb-2 block">
            Table Name <span className="text-rose-400">*</span>
          </label>
          <Input
            type="text"
            value={settings.name || ''}
            onChange={e => setSettings({ ...settings, name: e.target.value })}
            maxLength={30}
            placeholder="Limit to 30 characters"
            className={`h-10 bg-white/5 text-white ${hasAttemptedSubmit && !settings.name ? 'border-red-500 focus:border-red-500 ring-1 ring-red-500' : 'border-white/10 focus:border-[#126b6f]'}`}
          />
          {hasAttemptedSubmit && !settings.name && (
            <p className="text-red-500 text-[10px] mt-1.5 font-semibold uppercase tracking-wider">
              Table name is required
            </p>
          )}
        </div>

        {settings.mode !== 'tournament' && (
          <>
            <div className="grid grid-cols-2 gap-4">
              <div>
                <label className="text-xs font-semibold uppercase tracking-wider text-white/50 mb-2 flex items-center gap-1">
                  Min Bet
                  <div className="w-3 h-3 rounded-full bg-[#ffc53d] border-[1px] border-[#eaaa08] shadow-[0_0_2px_rgba(255,197,61,0.4)] relative overflow-hidden">
                    <div className="absolute top-0 right-0 w-1 h-1 bg-white/40 rounded-full blur-[1px]"></div>
                  </div>
                </label>
                <Input
                  type="text"
                  value={settings.minBet === '' as any ? '' : (settings.minBet || 0).toLocaleString()}
                  onChange={e => {
                    const valStr = e.target.value.replace(/,/g, '');
                    if (valStr === '') {
                      setSettings({ ...settings, minBet: '' as any });
                    } else {
                      const val = parseInt(valStr);
                      if (!isNaN(val)) {
                        setSettings({ ...settings, minBet: val, maxBet: val * 5, minBuyIn: val * 5 });
                      }
                    }
                  }}
                  className={`h-10 bg-white/5 text-white ${settings.minBet === '' as any || settings.minBet < 1 ? 'border-red-500 focus:border-red-500 ring-1 ring-red-500' : 'border-white/10 focus:border-[#126b6f]'}`}
                />
                {settings.minBet === '' as any || settings.minBet < 1 ? (
                  <p className="text-red-500 text-[10px] mt-1.5 font-semibold uppercase tracking-wider">
                    Must be at least 1
                  </p>
                ) : null}
              </div>
              <div>
                <label className="text-xs font-semibold uppercase tracking-wider text-white/50 mb-2 flex items-center gap-1">
                  Max Bet
                  <div className="w-3 h-3 rounded-full bg-[#ffc53d] border-[1px] border-[#eaaa08] shadow-[0_0_2px_rgba(255,197,61,0.4)] relative overflow-hidden">
                    <div className="absolute top-0 right-0 w-1 h-1 bg-white/40 rounded-full blur-[1px]"></div>
                  </div>
                </label>
                <Input
                  type="text"
                  value={settings.maxBet === '' as any ? '' : (settings.maxBet || 0).toLocaleString()}
                  onChange={e => {
                    const valStr = e.target.value.replace(/,/g, '');
                    if (valStr === '') {
                      setSettings({ ...settings, maxBet: '' as any });
                    } else {
                      const val = parseInt(valStr);
                      if (!isNaN(val)) {
                        setSettings({ ...settings, maxBet: val });
                      }
                    }
                  }}
                  className={`h-10 bg-white/5 text-white ${settings.maxBet === '' as any || (settings.maxBet > 0 && settings.maxBet < (settings.minBet || 1)) ? 'border-red-500 focus:border-red-500 ring-1 ring-red-500' : 'border-white/10 focus:border-[#126b6f]'}`}
                />
                {settings.maxBet === '' as any ? (
                  <p className="text-red-500 text-[10px] mt-1.5 font-semibold uppercase tracking-wider">
                    Required
                  </p>
                ) : settings.maxBet > 0 && settings.maxBet < (settings.minBet || 1) ? (
                  <p className="text-red-500 text-[10px] mt-1.5 font-semibold uppercase tracking-wider">
                    less than min bet
                  </p>
                ) : null}
              </div>
            </div>

            <div className="mt-4">
              <label className="text-xs font-semibold uppercase tracking-wider text-white/50 mb-2 flex items-center gap-1">
                Min Buy-In To Sit
                <div className="w-3 h-3 rounded-full bg-[#ffc53d] border-[1px] border-[#eaaa08] shadow-[0_0_2px_rgba(255,197,61,0.4)] relative overflow-hidden">
                  <div className="absolute top-0 right-0 w-1 h-1 bg-white/40 rounded-full blur-[1px]"></div>
                </div>
              </label>
              <Input
                type="text"
                value={settings.minBuyIn === '' as any ? '' : (settings.minBuyIn || (settings.minBet * 5)).toLocaleString()}
                onChange={e => {
                  const valStr = e.target.value.replace(/,/g, '');
                  if (valStr === '') {
                    setSettings({ ...settings, minBuyIn: '' as any });
                  } else {
                    const val = parseInt(valStr);
                    if (!isNaN(val)) {
                      setSettings({ ...settings, minBuyIn: val });
                    }
                  }
                }}
                className={`h-10 bg-white/5 text-white ${settings.minBuyIn === '' as any || (settings.minBuyIn > 0 && settings.minBuyIn < (settings.minBet || 1)) ? 'border-red-500 focus:border-red-500 ring-1 ring-red-500' : 'border-white/10 focus:border-[#126b6f]'}`}
              />
              {settings.minBuyIn === '' as any ? (
                <p className="text-red-500 text-[10px] mt-1.5 font-semibold uppercase tracking-wider">
                  Required
                </p>
              ) : settings.minBuyIn > 0 && settings.minBuyIn < (settings.minBet || 1) ? (
                <p className="text-red-500 text-[10px] mt-1.5 font-semibold uppercase tracking-wider">
                  less than min bet
                </p>
              ) : null}
            </div>
          </>
        )}

        <div className="grid grid-cols-2 gap-4">
          <div>
            <label className="text-xs font-semibold uppercase tracking-wider text-white/50 mb-2 block">
              Max Seats ({settings.mode === 'tournament' ? '3-15' : '1-7'})
            </label>
            <select
              value={settings.maxSeats.toString()}
              onChange={e => {
                const minSeatsAllowed = settings.mode === 'tournament' ? 3 : 1;
                const maxSeatsAllowed = settings.mode === 'tournament' ? 15 : 7;
                const newSeats = Math.min(maxSeatsAllowed, Math.max(minSeatsAllowed, parseInt(e.target.value) || minSeatsAllowed));
                const newSettings = { ...settings, maxSeats: newSeats };
                if (settings.mode === 'tournament' && newSettings.tournament) {
                  const newTournament = { ...newSettings.tournament };
                  newTournament.targetSurvivors = Math.max(1, Math.min(newTournament.targetSurvivors || 1, (newTournament.minSeats || 3) - 1));
                  if (newTournament.minSeats && newTournament.minSeats > newSeats) {
                    newTournament.minSeats = newSeats;
                  }
                  newSettings.tournament = newTournament;
                }
                setSettings(newSettings);
              }}
              className="w-full h-10 rounded-xl border border-white/10 bg-[#1a1b23] px-3 py-2 text-sm text-white focus:outline-none focus:border-[#126b6f]"
            >
              {(settings.mode === 'tournament' ? [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15] : [1, 2, 3, 4, 5, 6, 7]).map(n => (
                <option key={n} value={n}>{n}</option>
              ))}
            </select>
          </div>

          {settings.mode === 'tournament' && (
            <div>
              <label className="text-[10px] sm:text-xs font-semibold uppercase tracking-wider text-white/50 mb-2 block whitespace-nowrap">
                Min Seats (to start)
              </label>
              <select
                value={settings.tournament?.minSeats?.toString() || '3'}
                onChange={e => {
                  const minS = parseInt(e.target.value);
                  const tSettings = { ...settings.tournament!, minSeats: minS };
                  if (tSettings.isSurvivorCap && tSettings.targetSurvivors !== undefined && tSettings.targetSurvivors > minS - 1) {
                    tSettings.targetSurvivors = Math.max(1, minS - 1);
                  }
                  setSettings({ ...settings, tournament: tSettings });
                }}
                className="w-full h-10 rounded-xl border border-white/10 bg-[#1a1b23] px-3 py-2 text-sm text-white focus:outline-none focus:border-[#126b6f]"
              >
                {Array.from({ length: Math.min(settings.maxSeats, 7) }, (_, i) => i + 1).map(n => (
                  <option key={n} value={n}>{n}</option>
                ))}
              </select>
            </div>
          )}

          <div>
            <label className="text-xs font-semibold uppercase tracking-wider text-white/50 mb-2 block">
              Action Time
            </label>
            <select
              value={settings.actionTimeLimit.toString()}
              onChange={e => setSettings({ ...settings, actionTimeLimit: parseInt(e.target.value) })}
              className="w-full h-10 rounded-xl border border-white/10 bg-[#1a1b23] px-3 py-2 text-sm text-white focus:outline-none focus:border-[#126b6f]"
            >
              <option value={systemConfig.actionTimeLimit.fast.toString()}>Fast ({systemConfig.actionTimeLimit.fast}s)</option>
              <option value={systemConfig.actionTimeLimit.normal.toString()}>Normal ({systemConfig.actionTimeLimit.normal}s)</option>
              <option value={systemConfig.actionTimeLimit.slow.toString()}>Slow ({systemConfig.actionTimeLimit.slow}s)</option>
            </select>
          </div>

          {settings.mode === 'tournament' && (
            <div>
              <label
                className="text-[10px] sm:text-xs font-semibold uppercase tracking-wider text-white/50 mb-2 block whitespace-nowrap overflow-hidden text-ellipsis"
                title="Auto Cancel (Timeout)"
              >
                Auto Cancel (Timeout)
              </label>
              <select
                value={settings.tournament?.autoCloseAndRefundTimeHours?.toString() || '1'}
                onChange={e =>
                  setSettings({
                    ...settings,
                    tournament: { ...settings.tournament!, autoCloseAndRefundTimeHours: parseInt(e.target.value) },
                  })
                }
                className="w-full h-10 rounded-xl border border-white/10 bg-[#1a1b23] px-3 py-2 text-sm text-white focus:outline-none focus:border-[#126b6f]"
              >
                {[1, 2, 4, 8, 12, 24].map(h => (
                  <option key={h} value={h}>{h} Hour{h > 1 ? 's' : ''}</option>
                ))}
              </select>
            </div>
          )}
        </div>
      </div>

      <div className="hidden md:block w-px bg-white/10" />

      <div className="flex-1 space-y-4 md:pt-0 pt-2 flex flex-col justify-start">
        <div>
          <label className="text-xs font-semibold uppercase tracking-wider text-white/50 mb-2 block">
            Description
          </label>
          <Input
            type="text"
            value={settings.description || ''}
            onChange={e => setSettings({ ...settings, description: e.target.value })}
            maxLength={50}
            placeholder="Up to 50 chars..."
            className="h-10 bg-white/5 border-white/10 text-white focus:border-[#126b6f]"
          />
        </div>

        <div className="grid grid-cols-2 gap-4">
          <div>
            <label className="text-xs font-semibold uppercase tracking-wider text-white/50 mb-2 block">
              Table Visibility
            </label>
            <label className="flex h-10 w-full items-center justify-between px-3 rounded-xl border border-white/10 bg-white/5 shadow-sm cursor-pointer hover:border-white/20 transition-colors">
              <div className="flex items-center gap-1.5 min-w-0 pr-2">
                <span className="text-xs font-medium text-white shrink-0">{settings.isPublic ? 'Public' : 'Private'}</span>
                <span className="text-[10px] text-white/40 font-normal truncate mt-0.5">
                  {settings.isPublic ? '(Visible in lobby)' : '(Invite link only)'}
                </span>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <div
                  className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out ${settings.isPublic ? 'bg-[#126b6f]' : 'bg-white/20'}`}
                >
                  <input
                    type="checkbox"
                    checked={settings.isPublic}
                    onChange={e => setSettings({ ...settings, isPublic: e.target.checked })}
                    className="sr-only"
                  />
                  <span
                    className={`pointer-events-none inline-block h-4 w-4 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out ${settings.isPublic ? 'translate-x-4' : 'translate-x-0'}`}
                  />
                </div>
              </div>
            </label>
          </div>
          <div>
            <label className="text-xs font-semibold uppercase tracking-wider text-white/50 mb-2 block">
              Bet Visibility
            </label>
            <label className="flex h-10 w-full items-center justify-between px-3 rounded-xl border border-white/10 bg-white/5 shadow-sm cursor-pointer hover:border-white/20 transition-colors">
              <div className="flex items-center gap-1.5 min-w-0 pr-2">
                <span className="text-xs font-medium text-white shrink-0">Secret</span>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <div
                  className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out ${settings.secretBets ? 'bg-[#126b6f]' : 'bg-white/20'}`}
                >
                  <input
                    type="checkbox"
                    checked={settings.secretBets}
                    onChange={e => setSettings({ ...settings, secretBets: e.target.checked })}
                    className="sr-only"
                  />
                  <span
                    className={`pointer-events-none inline-block h-4 w-4 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out ${settings.secretBets ? 'translate-x-4' : 'translate-x-0'}`}
                  />
                </div>
              </div>
            </label>
          </div>
        </div>

        <div className="flex flex-col gap-2 mt-4">
          <div className="flex items-center justify-between p-3 rounded-xl border border-white/10 bg-white/5 shadow-sm overflow-hidden">
            <div className="flex flex-col flex-1 min-w-0 pr-2">
              <span className="text-xs font-semibold text-white/50 mb-1">Invite Link</span>
              <span className="text-sm font-mono text-white truncate">{`/t/${mockTableId}`}</span>
            </div>
            <button
              onClick={(e) => {
                e.preventDefault();
                onCopyLink(`/t/${mockTableId}`);
              }}
              className="p-2 bg-white/5 hover:bg-white/10 rounded-lg text-white/50 hover:text-white transition-colors shrink-0"
            >
              <Copy className="w-4 h-4" />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
