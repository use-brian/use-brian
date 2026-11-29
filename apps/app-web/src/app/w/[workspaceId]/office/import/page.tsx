"use client";
import { useParams } from "next/navigation";
import { OfficeImport } from "@/components/office/office-import";
export default function OfficeImportPage() {
  const { workspaceId = "" } = useParams<{ workspaceId: string }>();
  return <OfficeImport workspaceId={workspaceId} />;
}
