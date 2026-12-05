import React from 'react';
import { type TableSettings } from '@/store/gameStore';
import { Input } from '@/components/ui/Input';

interface HostTournamentSettingsSectionProps {
  settings: TableSettings;
  setSettings: React.Dispatch<React.SetStateAction<TableSettings>>;
}

export function HostTournamentSettingsSection({
  settings,
  setSettings,
}: HostTournamentSettingsSectionProps) {
  const trn = settings.tournament!;
  const maxWinners = (trn.minSeats || 3) - 1;

  return (
    <div className="flex flex-col gap-4 border-t border-white/10 pt-4 mt-6">
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="grid grid-cols-2 gap-2">
          <div>
            <label className="text-xs font-semibold uppercase tracking-wider text-white/50 mb-2 flex items-center gap-1 whitespace-nowrap">
              Ticket Price (Coins)
              <div className="w-3 h-3 rounded-full bg-[#ffc53d] border-[1px] border-[#eaaa08] shadow-[0_0_2px_rgba(255,197,61,0.4)] relative overflow-hidden">
                <div className="absolute top-0 right-0 w-1 h-1 bg-white/40 rounded-full blur-[1px]"></div>
              </div>
            </label>
            <Input
              type="text"
              value={trn.ticketPrice === '' as any ? '' : (trn.ticketPrice || 0).toLocaleString()}
              onChange={e => {
                const rawStr = e.target.value.replace(/,/g, '');
                if (rawStr === '') {
                  setSettings({ ...settings, tournament: { ...trn, ticketPrice: '' as any } });
                } else {
                  const val = parseInt(rawStr);
                  if (!isNaN(val)) {
                    setSettings({ ...settings, tournament: { ...trn, ticketPrice: val } });
                  }
                }
              }}
              className={`h-10 bg-white/5 text-white ${trn.ticketPrice === '' as any || trn.ticketPrice < 0 ? 'border-red-500 focus:border-red-500' : 'border-white/10 focus:border-[#126b6f]'}`}
            />
            {trn.ticketPrice === '' as any ? (
              <div className="text-[10px] text-red-500 mt-1.5">Ticket Price is required.</div>
            ) : trn.ticketPrice < 0 ? (
              <div className="text-[10px] text-red-500 mt-1.5">Must be at least 0.</div>
            ) : null}
          </div>

          <div>
            <label className="text-xs font-semibold uppercase tracking-wider text-emerald-300/80 mb-2 block whitespace-nowrap">
              Locked Allowance
            </label>
            <Input
              type="text"
              value={trn.startingChips === '' as any ? '' : (trn.startingChips || 5000).toLocaleString()}
              onChange={e => {
                const rawStr = e.target.value.replace(/,/g, '');
                if (rawStr === '') {
                  setSettings({ ...settings, tournament: { ...trn, startingChips: '' as any } });
                } else {
                  const val = parseInt(rawStr);
                  if (!isNaN(val)) {
                    setSettings({ ...settings, tournament: { ...trn, startingChips: val } });
                  }
                }
              }}
              className={`h-10 bg-white/5 text-emerald-300 ${trn.startingChips === '' as any || trn.startingChips < 100 ? 'border-red-500 focus:border-red-500' : 'border-white/10 focus:border-[#126b6f]'}`}
            />
            {trn.startingChips === '' as any ? (
              <div className="text-[10px] text-red-500 mt-1.5">Allowance is required.</div>
            ) : trn.startingChips < 100 ? (
              <div className="text-[10px] text-red-500 mt-1.5">Must be at least 100.</div>
            ) : null}
          </div>
        </div>

        <div className="grid grid-cols-2 gap-2">
          <div>
            <label className="text-[10px] sm:text-xs font-semibold uppercase tracking-wider text-white/50 mb-2 block whitespace-nowrap">
              Min Bet <span className="text-rose-400">*</span>
            </label>
            <Input
              type="text"
              value={trn.minBetChips === '' as any ? '' : (trn.minBetChips || 0).toLocaleString()}
              onChange={e => {
                const valStr = e.target.value.replace(/,/g, '');
                const val = valStr === '' ? '' as any : parseInt(valStr) || 0;
                setSettings({ ...settings, tournament: { ...trn, minBetChips: val } });
              }}
              className={`h-10 bg-white/5 text-sm text-white ${trn.minBetChips === '' as any || trn.minBetChips < 0 ? 'border-red-500 focus:border-red-500' : 'border-white/10 focus:border-[#126b6f]'}`}
            />
            {trn.minBetChips === '' as any ? (
              <div className="text-[10px] text-red-500 mt-1.5">Min bet is required.</div>
            ) : trn.minBetChips < 0 ? (
              <div className="text-[10px] text-red-500 mt-1.5">Must be at least 0.</div>
            ) : null}
          </div>

          <div>
            <label className="text-[10px] sm:text-xs font-semibold uppercase tracking-wider text-white/50 mb-2 block whitespace-nowrap">
              Min Side Bet
            </label>
            <Input
              type="text"
              value={trn.minSideBetChips === '' as any ? '' : (trn.minSideBetChips || 0).toLocaleString()}
              onChange={e => {
                const valStr = e.target.value.replace(/,/g, '');
                const val = valStr === '' ? '' as any : parseInt(valStr) || 0;
                setSettings({ ...settings, tournament: { ...trn, minSideBetChips: val } });
              }}
              className={`h-10 bg-white/5 text-sm text-white ${trn.minSideBetChips === '' as any || (trn.minSideBetChips !== undefined && trn.minSideBetChips < 0) ? 'border-red-500 focus:border-red-500' : 'border-white/10 focus:border-[#126b6f]'}`}
            />
            {trn.minSideBetChips === '' as any ? (
              <div className="text-[10px] text-red-500 mt-1.5">Required.</div>
            ) : (trn.minSideBetChips !== undefined && trn.minSideBetChips < 0) ? (
              <div className="text-[10px] text-red-500 mt-1.5">Must be at least 0.</div>
            ) : null}
          </div>
        </div>

        <div className="grid grid-cols-2 gap-2">
          <div className="group relative">
            <label className="text-[10px] font-semibold uppercase tracking-wider text-white/50 mb-2 block whitespace-nowrap">
              Host Fee (%)
            </label>
            <Input
              type="text"
              value={trn.hostFeePct === '' as any ? '' : trn.hostFeePct ?? ''}
              onChange={e => {
                const val = e.target.value.replace(/,/g, '');
                if (val === '') {
                  setSettings({ ...settings, tournament: { ...trn, hostFeePct: '' as any } });
                } else {
                  setSettings({ ...settings, tournament: { ...trn, hostFeePct: parseInt(val) || 0 } });
                }
              }}
              className={`h-10 bg-white/5 text-sm ${trn.hostFeePct === '' as any || trn.hostFeePct < 0 || trn.hostFeePct > 5 ? 'border-red-500 text-white focus:border-red-500' : 'border-white/10 text-white focus:border-[#126b6f]'}`}
            />
            {trn.hostFeePct === '' as any ? (
              <div className="text-[10px] text-red-500 mt-1.5">Required.</div>
            ) : trn.hostFeePct < 0 || trn.hostFeePct > 5 ? (
              <div className="text-[10px] text-red-500 mt-1.5">Must be 0 to 5%.</div>
            ) : null}
          </div>
          <div>
            <label className="text-[10px] font-semibold uppercase tracking-wider text-white/50 mb-2 block whitespace-nowrap">
              Platform Fee
            </label>
            <Input
              type="number"
              value="2"
              readOnly
              className="h-10 bg-black/40 border-white/5 text-white/50 text-sm focus:outline-none focus:ring-0 cursor-default"
            />
          </div>
        </div>
      </div>

      <div className="flex flex-col gap-4 border border-white/10 rounded-xl p-4 bg-black/20">
        <label className="text-xs font-semibold uppercase tracking-wider text-white mb-2 block">
          Win Conditions &amp; Parameters (Select at least one win condition)
        </label>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-6">
          <div className="flex flex-col gap-3">
            <div className="flex items-center flex-wrap gap-3">
              <label className="flex items-center gap-2 cursor-pointer w-fit">
                <input
                  type="checkbox"
                  checked={trn.isSurvivorCap}
                  onChange={e => {
                    const checked = e.target.checked;
                    const newT = { ...trn, isSurvivorCap: checked };
                    if (checked) {
                      newT.prizeDistribution = 'survivorPaytable';
                    } else {
                      if (!newT.isHardCapRounds) {
                        newT.isHardCapRounds = true;
                      }
                      newT.prizeDistribution = 'splitByChips';
                    }
                    setSettings({ ...settings, tournament: newT });
                  }}
                  className="w-4 h-4 rounded bg-[#1a1b23] border-white/10 accent-[#126b6f]"
                />
                <span className="text-sm font-semibold text-white whitespace-nowrap">Survivor Cap</span>
              </label>
            </div>
          </div>

          <div className="flex flex-col gap-3">
            <div className="flex items-center flex-wrap gap-3">
              <label className="flex items-center gap-2 cursor-pointer w-fit">
                <input
                  type="checkbox"
                  checked={trn.isHardCapRounds}
                  onChange={e => {
                    const checked = e.target.checked;
                    const newT = { ...trn, isHardCapRounds: checked };
                    if (!checked && !newT.isSurvivorCap) {
                      newT.isSurvivorCap = true;
                      newT.prizeDistribution = 'survivorPaytable';
                    }
                    if (!checked && newT.isScheduledEscalation) {
                      newT.isScheduledEscalation = false;
                      newT.isForcedAnte = true;
                    }
                    setSettings({ ...settings, tournament: newT });
                  }}
                  className="w-4 h-4 rounded bg-[#1a1b23] border-white/10 accent-[#126b6f]"
                />
                <span className="text-sm font-semibold text-white whitespace-nowrap">Round Cap</span>
              </label>
              {trn.isHardCapRounds && (
                <div className="flex flex-col gap-1">
                  <div className="flex items-center gap-2 bg-white/5 border border-white/10 rounded-md px-2 py-1">
                    <label className="text-[10px] font-semibold uppercase tracking-wider text-white/50 whitespace-nowrap">
                      Rounds (20-1000)
                    </label>
                    <Input
                      type="text"
                      value={trn.maxRounds === '' as any ? '' : (trn.maxRounds || 0).toLocaleString()}
                      onChange={e => {
                        const valStr = e.target.value.replace(/,/g, '');
                        if (valStr === '') {
                          setSettings({ ...settings, tournament: { ...trn, maxRounds: '' as any } });
                        } else {
                          const val = parseInt(valStr);
                          if (!isNaN(val)) {
                            setSettings({ ...settings, tournament: { ...trn, maxRounds: val } });
                          }
                        }
                      }}
                      placeholder="Rnds"
                      className={`h-6 w-12 text-center text-sm bg-transparent border-none focus:outline-none focus:border-none p-0 !ring-0 ${trn.maxRounds === '' as any || trn.maxRounds < 20 || trn.maxRounds > 1000 ? 'text-red-500' : 'text-white'}`}
                    />
                  </div>
                  {trn.maxRounds === '' as any ? (
                    <div className="text-[10px] text-red-500 mt-0.5 leading-tight">Required</div>
                  ) : trn.maxRounds < 20 || trn.maxRounds > 1000 ? (
                    <div className="text-[10px] text-red-500 mt-0.5 leading-tight whitespace-nowrap">Must be 20 to 1000</div>
                  ) : null}
                </div>
              )}
            </div>
          </div>
        </div>

        <hr className="border-white/10 my-1" />

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-6 pt-2">
          <div className="flex flex-col gap-3">
            <label className="text-xs font-semibold uppercase tracking-wider text-white/50 mb-1 block">
              Escalation Settings
            </label>

            <div className="flex flex-col gap-2">
              <div className="flex items-center gap-3">
                <label className="flex items-center gap-2 cursor-pointer w-fit">
                  <input
                    type="checkbox"
                    checked={trn.isForcedAnte}
                    onChange={e => setSettings({ ...settings, tournament: { ...trn, isForcedAnte: e.target.checked } })}
                    className="w-4 h-4 rounded bg-[#1a1b23] border-white/10 accent-[#126b6f]"
                  />
                  <span className="text-sm font-semibold text-white">Forced Ante</span>
                </label>
                {trn.isForcedAnte && (
                  <div className="flex flex-col gap-1">
                    <div className="flex items-center gap-2">
                      <label className="text-[10px] font-semibold uppercase tracking-wider text-white/50 whitespace-nowrap">
                        Ante % (Max 2)
                      </label>
                      <Input
                        type="text"
                        value={trn.antePct === '' as any ? '' : (trn.antePct || 0).toLocaleString()}
                        onChange={e => {
                          const valStr = e.target.value.replace(/,/g, '');
                          if (valStr === '') {
                            setSettings({ ...settings, tournament: { ...trn, antePct: '' as any } });
                          } else {
                            const val = parseInt(valStr);
                            if (!isNaN(val)) {
                              setSettings({ ...settings, tournament: { ...trn, antePct: val } });
                            }
                          }
                        }}
                        className={`h-8 max-w-[60px] bg-white/5 text-white ${trn.antePct === '' as any || trn.antePct < 0 || trn.antePct > 2 ? 'border-red-500 focus:border-red-500' : 'border-white/10 focus:border-[#126b6f]'} text-sm px-2 text-center`}
                      />
                    </div>
                    {trn.antePct === '' as any ? (
                      <div className="text-[10px] text-red-500 mt-0.5 leading-tight">Required</div>
                    ) : trn.antePct < 0 || trn.antePct > 2 ? (
                      <div className="text-[10px] text-red-500 mt-0.5 leading-tight whitespace-nowrap">Must be 0 to 2</div>
                    ) : null}
                  </div>
                )}
              </div>

              <div className="flex items-center gap-3">
                <label className="flex items-center gap-2 cursor-pointer w-fit">
                  <input
                    type="checkbox"
                    checked={trn.isScheduledEscalation}
                    onChange={e => setSettings({ ...settings, tournament: { ...trn, isScheduledEscalation: e.target.checked } })}
                    className="w-4 h-4 rounded bg-[#1a1b23] border-white/10 accent-[#126b6f]"
                  />
                  <span className="text-sm font-semibold text-white">Double Blinds</span>
                </label>
                {trn.isScheduledEscalation && (
                  <div className="flex flex-col gap-1">
                    <div className="flex items-center gap-2">
                      <label className="text-[10px] font-semibold uppercase tracking-wider text-white/50 whitespace-nowrap">
                        X Rounds (5-30)
                      </label>
                      <Input
                        type="text"
                        value={trn.escalationRounds === '' as any ? '' : (trn.escalationRounds || 0).toLocaleString()}
                        onChange={e => {
                          const valStr = e.target.value.replace(/,/g, '');
                          if (valStr === '') {
                            setSettings({ ...settings, tournament: { ...trn, escalationRounds: '' as any } });
                          } else {
                            const val = parseInt(valStr);
                            if (!isNaN(val)) {
                              setSettings({ ...settings, tournament: { ...trn, escalationRounds: val } });
                            }
                          }
                        }}
                        className={`h-8 max-w-[60px] bg-white/5 text-white ${trn.escalationRounds === '' as any || trn.escalationRounds < 5 || trn.escalationRounds > 30 ? 'border-red-500 focus:border-red-500' : 'border-white/10 focus:border-[#126b6f]'} text-sm px-2 text-center`}
                      />
                    </div>
                    {trn.escalationRounds === '' as any ? (
                      <div className="text-[10px] text-red-500 mt-0.5 leading-tight">Required</div>
                    ) : trn.escalationRounds < 5 || trn.escalationRounds > 30 ? (
                      <div className="text-[10px] text-red-500 mt-0.5 leading-tight whitespace-nowrap">Must be 5 to 30</div>
                    ) : null}
                  </div>
                )}
              </div>
            </div>
          </div>

          <div className="flex flex-col gap-2">
            {trn.isSurvivorCap && (
              <div className="flex flex-col gap-1 mb-2 pt-2 border-t border-white/5">
                <label className="text-[10px] font-semibold uppercase tracking-wider text-white/50 mb-1">
                  Target Winners (Max {maxWinners})
                </label>
                <div className="flex items-center w-full gap-2 bg-[#1a1b23] border border-white/10 rounded-xl px-2 py-1 focus-within:border-[#126b6f] focus-within:ring-1 focus-within:ring-[#126b6f]">
                  <Input
                    type="text"
                    value={trn.targetSurvivors === '' as any ? '' : trn.targetSurvivors ?? ''}
                    onChange={e => {
                      const valStr = e.target.value.replace(/,/g, '');
                      if (valStr === '') {
                        setSettings({ ...settings, tournament: { ...trn, targetSurvivors: '' as any } });
                      } else {
                        setSettings({ ...settings, tournament: { ...trn, targetSurvivors: parseInt(valStr) || 0 } });
                      }
                    }}
                    className={`h-8 w-full bg-transparent border-none focus:outline-none focus:border-none p-0 px-1 !ring-0 ${(trn.targetSurvivors === '' as any || trn.targetSurvivors < 1 || trn.targetSurvivors > maxWinners) ? 'text-red-500' : 'text-white'}`}
                  />
                </div>
                {trn.targetSurvivors === '' as any ? (
                  <div className="text-[10px] text-red-500 mt-0.5 leading-tight">Required</div>
                ) : (trn.targetSurvivors < 1 || trn.targetSurvivors > maxWinners) ? (
                  <div className="text-[10px] text-red-500 mt-0.5 leading-tight whitespace-nowrap">
                    Must be between 1 and {maxWinners}
                  </div>
                ) : null}
              </div>
            )}

            <label className="text-xs font-semibold uppercase tracking-wider text-white/50 mb-1 flex justify-between">
              <span>Prize Pool</span>
            </label>
            <select
              value={trn.prizeDistribution}
              onChange={e => setSettings({ ...settings, tournament: { ...trn, prizeDistribution: e.target.value as any } })}
              className="w-full h-10 rounded-xl border border-white/10 bg-[#1a1b23] px-3 py-2 text-sm text-white focus:outline-none focus:border-[#126b6f]"
            >
              <option value="survivorPaytable" disabled={!trn.isSurvivorCap} className={!trn.isSurvivorCap ? 'opacity-30' : ''}>
                {(() => {
                  const t = trn.targetSurvivors || 1;
                  if (t === 1) return '100%';
                  if (t === 2) return '70% / 30%';
                  if (t === 3) return '50% / 30% / 20%';
                  if (t === 4) return '40% / 30% / 20% / 10%';
                  if (t === 5) return '35% / 25% / 20% / 15% / 5%';
                  return '30% / 20% / 15% / 15% / 10% / ...';
                })()} {!trn.isSurvivorCap ? '(Requires Survivor Cap)' : ''}
              </option>
              <option value="splitByChips" disabled={trn.isSurvivorCap} className={trn.isSurvivorCap ? 'opacity-30' : ''}>
                Split By Game Coins {trn.isSurvivorCap ? '(Disabled: Survivor Cap)' : ''}
              </option>
            </select>
            {trn.isSurvivorCap && (
              <div className="text-[10px] text-orange-400/80 mt-1 italic">
                * &quot;Split By Game Coins&quot; is disabled while Survivor Cap is active.
              </div>
            )}
            {trn.prizeDistribution === 'splitByChips' && (
              <div className="text-[10px] text-white/50 mt-1 italic">
                All remaining players split prize proportionally by Game Coins.
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
