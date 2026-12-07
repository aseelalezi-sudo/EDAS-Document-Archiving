import { Transform, Type } from "class-transformer";
import { RetentionAction } from "@prisma/client";
import { IsBoolean, IsEnum, IsIn, IsInt, IsOptional, IsString, IsUUID, Max, MaxLength, Min } from "class-validator";

export class ListRetentionQuery {
  @IsOptional()
  @IsString()
  status?: string;

  @IsOptional()
  @IsEnum(RetentionAction)
  action?: RetentionAction;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  q?: string;

  @IsOptional()
  @IsIn(["due", "week", "month"])
  urgency?: "due" | "week" | "month";

  @IsOptional()
  @IsIn(["held", "free"])
  hold?: "held" | "free";

  @IsOptional()
  @Transform(({ value }) => value === true || value === "true")
  @IsBoolean()
  dueOnly?: boolean;

  @IsOptional()
  @IsUUID()
  departmentId?: string;

  @IsOptional()
  @IsUUID()
  policyId?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  pageSize?: number = 25;
}
