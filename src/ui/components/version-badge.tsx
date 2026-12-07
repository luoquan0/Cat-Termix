import { useTranslation } from "react-i18next";

interface VersionBadgeProps {
  status: "up_to_date" | "requires_update" | "beta" | "unknown";
  releaseUrl?: string;
  className?: string;
}

export function VersionBadge({ status, className = "" }: VersionBadgeProps) {
  const { t } = useTranslation();
  if (status !== "requires_update") return null;

  const badgeClassName = `text-[10px] px-1.5 py-0.5 font-semibold leading-none bg-yellow-500/20 text-yellow-400${
    className ? ` ${className}` : ""
  }`;
  const label = t("dashboard.updateAvailable").toUpperCase();

  // Update status stays visible, but white-label builds do not expose upstream links.
  return <span className={badgeClassName}>{label}</span>;
}
