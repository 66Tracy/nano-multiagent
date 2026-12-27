import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { identityRequests } from "@nano/product-contracts/im-identity-http";
import { sendImJson } from "../../auth/auth-fetch";
import { currentUser } from "../../auth/member-api";
import { isTeamAdmin, useAuthStore } from "../../auth/auth-store";
import { invalidateAuthConfig } from "../../auth/use-auth-config";
import { useTranslation } from "../../../i18n";

/** Team identity and admission settings shared by hosted and remote team management. */
export function TeamSettingsCard({ embedded = false }: { embedded?: boolean } = {}) {
  const { t } = useTranslation();
  const user = useAuthStore(s => s.user);
  const client = useQueryClient();
  const [nameDraft, setNameDraft] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const query = useQuery({
    queryKey: ["team", "settings"],
    queryFn: () => sendImJson(identityRequests.teamSettings()),
    enabled: isTeamAdmin(user),
  });
  const save = useMutation({
    mutationFn: (body: { name: string; public_application_enabled: boolean }) => sendImJson(identityRequests.updateTeamSettings(body)),
    onSuccess: async updated => {
      client.setQueryData(["team", "settings"], updated);
      setNameDraft(null);
      setSaved(true);
      invalidateAuthConfig();
      useAuthStore.getState().replaceUser(await currentUser());
      window.dispatchEvent(new Event("crewden:workspaces-updated"));
    },
  });
  if (!isTeamAdmin(user)) return null;
  const currentName = nameDraft ?? query.data?.name ?? "";
  const trimmedName = currentName.trim();
  const nameDirty = Boolean(query.data && trimmedName && trimmedName !== query.data.name);

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!nameDirty || !query.data || save.isPending) return;
    save.mutate({ ...query.data, name: trimmedName });
  }
  return <section className="settings-card settings-section team-settings-card">
    <header><h2>{t("teamSettings.title")}</h2></header>
    {query.isLoading && <p role="status">{t("common.loading")}</p>}
    {query.isError && <p role="alert">{t("company.loadFailed")} <button className="im-btn im-btn-muted" onClick={() => void query.refetch()}>{t("common.retry")}</button></p>}
    {query.data && <div className="settings-section-content">
      <form onSubmit={submit} className="settings-row !items-end !border-b-0 !pb-2">
        <label className="min-w-0 flex-1 font-medium text-[13px]" htmlFor="team-name">{t("teamSettings.name")}
          <input id="team-name" className="im-input mt-2 w-full" maxLength={128} required value={currentName} disabled={save.isPending} onChange={event => {setNameDraft(event.target.value);setSaved(false);}} />
        </label>
        <button className={nameDirty && !embedded ? "im-btn im-btn-primary" : "im-btn im-btn-muted"} type="submit" disabled={save.isPending || !nameDirty}>{t("common.save")}</button>
      </form>
      <div className="team-settings-switch-row">
        <div className="team-settings-switch-copy">
          <span className="team-settings-switch-eyebrow">{t("teamSettings.joinOptions")}</span>
          <span className="team-settings-switch-title">{t("teamSettings.allowApplications")}</span>
          <p className="team-settings-switch-hint">{t("teamSettings.applicationsHint")}</p>
        </div>
        <label className="im-pill-switch">
          <input
            type="checkbox"
            aria-label={t("teamSettings.allowApplications")}
            checked={query.data.public_application_enabled}
            disabled={save.isPending}
            onChange={event => {
              setSaved(false);
              save.mutate({ name: query.data!.name, public_application_enabled: event.target.checked });
            }}
          />
          <span className="im-pill-switch-track" aria-hidden="true" />
        </label>
      </div>
      {save.isError && <p role="alert" className="mt-2 text-[13px] text-im-danger">{t("company.updateFailed")}</p>}
      {saved && <p role="status" className="mt-2 text-[13px] text-[var(--im-success-text)]">{t("teamSettings.saved")}</p>}
    </div>}
  </section>;
}
