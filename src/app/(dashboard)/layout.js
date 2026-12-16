import DashboardLayout from "@/shared/components/layouts/DashboardLayout";
import DashboardCacheInvalidator from "./DashboardCacheInvalidator";

export default function DashboardRootLayout({ children }) {
  return (
    <>
      <DashboardCacheInvalidator />
      <DashboardLayout>{children}</DashboardLayout>
    </>
  );
}
