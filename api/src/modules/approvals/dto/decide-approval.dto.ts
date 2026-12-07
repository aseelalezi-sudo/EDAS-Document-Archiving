import { IsIn, IsInt, IsOptional, IsString, Min } from "class-validator";

export type Decision = "APPROVED" | "REJECTED";

export class DecideApprovalDto {
  @IsIn(["APPROVED", "REJECTED"])
  decision!: Decision;

  @IsInt()
  @Min(1)
  stepOrder!: number;

  @IsOptional()
  @IsString()
  comment?: string;
}
